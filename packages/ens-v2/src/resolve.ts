import {
  decodeFunctionResult,
  encodeFunctionData,
  parseAbi,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
} from "viem";
import { SEPOLIA_ENS_V2 as A, dnsEncode, namehash, universalResolverV2Abi } from "./index.js";

const profileAbi = parseAbi([
  "function text(bytes32 node, string key) view returns (string)",
  // ENSIP-24: function data(bytes32 node, string calldata key) external view returns (bytes memory)
  "function data(bytes32 node, string key) view returns (bytes)",
  // ENSIP-9: function addr(bytes32 node, uint256 coinType) external view returns (bytes memory)
  "function addr(bytes32 node, uint256 coinType) view returns (bytes)",
]);

type Pc = PublicClient<Transport, Chain>;

export async function findResolver(pc: Pc, name: string, blockNumber?: bigint): Promise<Address> {
  const [resolver] = await pc.readContract({
    address: A.universalResolverV2, abi: universalResolverV2Abi, functionName: "findResolver",
    args: [dnsEncode(name)], blockNumber,
  });
  return resolver;
}

async function resolve(pc: Pc, name: string, call: Hex, blockNumber?: bigint): Promise<Hex> {
  const [data] = await pc.readContract({
    address: A.universalResolverV2, abi: universalResolverV2Abi, functionName: "resolve",
    args: [dnsEncode(name), call], blockNumber,
  });
  return data;
}

/** Text record as a client reads it: UniversalResolverV2.resolve(name, text(node, key)). */
export async function resolveText(pc: Pc, name: string, key: string, blockNumber?: bigint): Promise<string> {
  const call = encodeFunctionData({ abi: profileAbi, functionName: "text", args: [namehash(name), key] });
  return decodeFunctionResult({ abi: profileAbi, functionName: "text", data: await resolve(pc, name, call, blockNumber) });
}

/** ENSIP-24 data record through UniversalResolverV2. */
export async function resolveData(pc: Pc, name: string, key: string, blockNumber?: bigint): Promise<Hex> {
  const call = encodeFunctionData({ abi: profileAbi, functionName: "data", args: [namehash(name), key] });
  return decodeFunctionResult({ abi: profileAbi, functionName: "data", data: await resolve(pc, name, call, blockNumber) });
}

/** ENSIP-9/11 address of a coin type, as raw bytes (20 bytes for an EVM chain). */
export async function resolveAddr(pc: Pc, name: string, coinType: bigint, blockNumber?: bigint): Promise<Hex> {
  const call = encodeFunctionData({ abi: profileAbi, functionName: "addr", args: [namehash(name), coinType] });
  return decodeFunctionResult({ abi: profileAbi, functionName: "addr", data: await resolve(pc, name, call, blockNumber) });
}
