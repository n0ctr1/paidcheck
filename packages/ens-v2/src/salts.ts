import { encodeAbiParameters, keccak256, namehash, stringToHex } from "viem";

/**
 * Deterministic VerifiableFactory salts. The factory mixes in the deployer:
 * outerSalt = keccak256(abi.encode(msg.sender, salt)), so a (deployer, name)
 * pair always maps to the same proxy address and a re-run can detect that the
 * proxy already exists via predictProxyAddress(deployer, salt).
 *
 * Shape follows the docs (ensv2/verifiable-factory): keccak256(tag, id, version).
 * We key by namehash of the full name, which is fixed by the label once the
 * parent is fixed.
 */
function salt(tag: string, name: string, version: bigint): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }],
        [keccak256(stringToHex(tag)), namehash(name), version],
      ),
    ),
  );
}

/** Salt for the PermissionedResolver instance that serves `name` (e.g. "spike.paidcheck.eth"). */
export const resolverSalt = (name: string, version = 0n) => salt("paidcheck.PermissionedResolver", name, version);

/** Salt for the UserRegistry that holds the children of `parentName` (e.g. "paidcheck.eth"). */
export const userRegistrySalt = (parentName: string, version = 0n) =>
  salt("paidcheck.UserRegistry", parentName, version);
