// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20 {
    function transfer(address to, uint256 value) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

/// A buyer agent's wallet on Tachi that only pays payees paidcheck has bound.
///
/// The agent (owner) keeps its funds here and pays through `pay`. Each payment carries a
/// PayeeAttestation that paidcheck's /check signs when a payee reads `bound`: the payee
/// address belongs to the agent identity the buyer meant to pay (ERC-8004 agent wallet,
/// ERC-8478 binding, ENS records), for one resource, until `validUntil`. The contract
/// rejects a payment when:
///   - the attestation was not signed by `attester` for exactly this payee and resource
///     (an impostor's payTo has no bound attestation, so paying it reverts),
///   - it has expired, or was used already,
///   - the payment would exceed the owner's daily spending limit.
/// `evidence` is the keccak256 of the report the agent relied on (outcomes and the blocks
/// read on each chain), so every payment pins what was checked.
contract PayeeGuard {
    bytes32 public constant ATTESTATION_TYPEHASH =
        keccak256("PayeeAttestation(address payee,bytes32 resource,bytes32 evidence,uint64 validUntil)");
    bytes32 public immutable DOMAIN_SEPARATOR;

    IERC20 public immutable token;
    address public immutable attester;
    address public immutable owner;
    uint256 public dailyLimit;
    uint256 public spentToday;
    uint256 public day;
    mapping(bytes32 => bool) public used;

    event Paid(address indexed payee, uint256 amount, bytes32 indexed resource, bytes32 evidence);
    event LimitSet(uint256 dailyLimit);

    error NotOwner();
    error UnboundPayee(address recovered);
    error Expired(uint64 validUntil);
    error AlreadyUsed(bytes32 digest);
    error OverDailyLimit(uint256 wouldSpend, uint256 dailyLimit);

    constructor(IERC20 token_, address attester_, uint256 dailyLimit_) {
        token = token_;
        attester = attester_;
        owner = msg.sender;
        dailyLimit = dailyLimit_;
        DOMAIN_SEPARATOR = keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId)"),
            keccak256("paidcheck"), keccak256("1"), block.chainid
        ));
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    function setDailyLimit(uint256 dailyLimit_) external onlyOwner {
        dailyLimit = dailyLimit_;
        emit LimitSet(dailyLimit_);
    }

    function digestOf(address payee, bytes32 resource, bytes32 evidence, uint64 validUntil) public view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR,
            keccak256(abi.encode(ATTESTATION_TYPEHASH, payee, resource, evidence, validUntil))));
    }

    function pay(
        address payee, uint256 amount, bytes32 resource, bytes32 evidence, uint64 validUntil,
        uint8 v, bytes32 r, bytes32 s
    ) external onlyOwner {
        bytes32 digest = digestOf(payee, resource, evidence, validUntil);
        address recovered = ecrecover(digest, v, r, s);
        if (recovered == address(0) || recovered != attester) revert UnboundPayee(recovered);
        if (block.timestamp > validUntil) revert Expired(validUntil);
        if (used[digest]) revert AlreadyUsed(digest);
        uint256 today = block.timestamp / 1 days;
        uint256 spent = today == day ? spentToday : 0;
        if (spent + amount > dailyLimit) revert OverDailyLimit(spent + amount, dailyLimit);
        used[digest] = true;
        day = today;
        spentToday = spent + amount;
        require(token.transfer(payee, amount), "transfer");
        emit Paid(payee, amount, resource, evidence);
    }

    /// The owner takes its funds back (no attestation needed to pay yourself).
    function withdraw(uint256 amount) external onlyOwner {
        require(token.transfer(owner, amount), "transfer");
    }
}
