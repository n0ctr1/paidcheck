import { encodeAbiParameters, type Address, type Hex } from "viem";

/**
 * ENSIP-28: ENS Name Owned Accounts (https://docs.ens.domains/ensip/28, draft).
 *
 * Listing record (ENSIP-24 data): key "accounts[<chain-id>]", <chain-id> = EVM chain id,
 * base-10, no leading zeros; value abi.encode(address account1, address account2, ...).
 * Proof record: key "accounts[<chain-id>][<account>]", <account> = "0x" + lowercase hex;
 * value abi.encode(uint256 expiresAt, bytes signature).
 * Optional "accounts-chains": abi.encode(uint256 chainId1, ...).
 *
 * Consent (EIP-712): domain { name: "ENS Name Owned Accounts", version: "1",
 * chainId: <the chain the name's records are on> } with no verifyingContract;
 * Consent { bytes32 node; uint256 accountChainId; address account; uint256 expiresAt; }.
 */
export const ENSIP28_DOMAIN_NAME = "ENS Name Owned Accounts";
export const ENSIP28_DOMAIN_VERSION = "1";

export const consentTypes = {
  Consent: [
    { name: "node", type: "bytes32" },
    { name: "accountChainId", type: "uint256" },
    { name: "account", type: "address" },
    { name: "expiresAt", type: "uint256" },
  ],
} as const;

export interface Consent {
  node: Hex;
  accountChainId: bigint;
  account: Address;
  expiresAt: bigint;
}

export const consentDomain = (recordsChainId: number) => ({
  name: ENSIP28_DOMAIN_NAME,
  version: ENSIP28_DOMAIN_VERSION,
  chainId: recordsChainId,
});

export const accountsKey = (chainId: number | bigint) => `accounts[${BigInt(chainId).toString(10)}]`;
export const accountProofKey = (chainId: number | bigint, account: Address) =>
  `accounts[${BigInt(chainId).toString(10)}][${account.toLowerCase()}]`;
export const ACCOUNTS_CHAINS_KEY = "accounts-chains";

export const encodeAccounts = (accounts: Address[]): Hex =>
  encodeAbiParameters(accounts.map(() => ({ type: "address" })), accounts);
export const encodeAccountProof = (expiresAt: bigint, signature: Hex): Hex =>
  encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [expiresAt, signature]);
export const encodeAccountsChains = (chainIds: bigint[]): Hex =>
  encodeAbiParameters(chainIds.map(() => ({ type: "uint256" })), chainIds);
