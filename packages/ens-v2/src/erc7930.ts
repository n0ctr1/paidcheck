import { bytesToHex, hexToBytes, isAddress, getAddress, type Address, type Hex } from "viem";

/**
 * ERC-7930 Interoperable Address, version 1, EVM (CAIP-2 namespace eip155) only.
 *
 * Layout (https://eips.ethereum.org/EIPS/eip-7930):
 *   Version (2 bytes, 0x0001) | ChainType (2 bytes, 0x0000 = eip155)
 *   | ChainReferenceLength (1) | ChainReference (big-endian chain id, minimal bytes)
 *   | AddressLength (1) | Address
 *
 * Checked against ENSIP-25's example (chain 1, registry 0x8004a169...):
 *   0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432
 * and ENSIP-31's Base USDC example (chain 8453 -> 0x2105).
 */
export function encodeEvmInteropAddress(chainId: number | bigint, address?: Address): Hex {
  const id = BigInt(chainId);
  if (id <= 0n) throw new Error("chain id must be positive");
  const ref: number[] = [];
  for (let v = id; v > 0n; v >>= 8n) ref.unshift(Number(v & 0xffn));
  if (ref.length > 255) throw new Error("chain id too large");
  const addr = address ? hexToBytes(getAddress(address)) : new Uint8Array();
  return bytesToHex(Uint8Array.from([0x00, 0x01, 0x00, 0x00, ref.length, ...ref, addr.length, ...addr]));
}

export interface EvmInteropAddress {
  chainId: bigint;
  /** Undefined when the address is empty (a bare chain identifier). */
  address?: Address;
}

/** Strict decoder for EVM interoperable addresses; throws on any malformed input. */
export function decodeEvmInteropAddress(hex: Hex): EvmInteropAddress {
  const b = hexToBytes(hex);
  if (b.length < 6) throw new Error("too short");
  if (b[0] !== 0x00 || b[1] !== 0x01) throw new Error("unsupported version");
  if (b[2] !== 0x00 || b[3] !== 0x00) throw new Error("not an eip155 chain type");
  const refLen = b[4]!;
  if (refLen === 0) throw new Error("missing chain reference");
  const addrLenAt = 5 + refLen;
  if (b.length < addrLenAt + 1) throw new Error("truncated");
  let chainId = 0n;
  for (const x of b.slice(5, addrLenAt)) chainId = (chainId << 8n) | BigInt(x);
  const addrLen = b[addrLenAt]!;
  if (b.length !== addrLenAt + 1 + addrLen) throw new Error("length mismatch");
  if (addrLen === 0) return { chainId };
  if (addrLen !== 20) throw new Error("EVM address must be 20 bytes");
  const address = bytesToHex(b.slice(addrLenAt + 1));
  if (!isAddress(address)) throw new Error("bad address");
  return { chainId, address: getAddress(address) };
}
