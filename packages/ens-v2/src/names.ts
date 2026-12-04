import { bytesToHex, keccak256, namehash, stringToBytes, toHex, type Hex } from "viem";

/**
 * DNS wire-format encoding of a name (RFC 1035 section 3.1), as taken by
 * ENSv2 resolver setters, e.g. setText(bytes name, string key, string value).
 * Labels must be 1..255 bytes; ENS allows labels longer than 63, which DNS
 * does not, and so does this encoder.
 */
export function dnsEncode(name: string): Hex {
  if (name === "") return "0x00";
  const parts: number[] = [];
  for (const label of name.split(".")) {
    const b = stringToBytes(label);
    if (b.length === 0 || b.length > 255) throw new Error(`invalid label in "${name}"`);
    parts.push(b.length, ...b);
  }
  parts.push(0);
  return bytesToHex(Uint8Array.from(parts));
}

/** Registry "anyId" of a label: uint256(keccak256(label)) (docs tutorial-contract-developers). */
export const labelId = (label: string): bigint => BigInt(keccak256(toHex(label)));

/**
 * Resolver resource for a string argument (text or data key):
 * keccak256(bytes(key)) (docs ensv2/permissioned-resolver, "Resources").
 */
export const keyResource = (key: string): bigint => BigInt(keccak256(toHex(key)));

export { namehash };
