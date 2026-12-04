import type { Address } from "viem";
import { encodeEvmInteropAddress } from "./erc7930.js";

/**
 * ENSIP-25 text record key linking an ENS name to an agent registry entry
 * (https://docs.ens.domains/ensip/25):
 *   "agent-registration[<registry>][<agentId>]"
 * where <registry> is the ERC-7930 interoperable address of the registry, 0x-prefixed,
 * and <agentId> "MUST NOT contain the characters [ or ]".
 * Value: "MUST be a non-empty string. Implementations SHOULD set the value to "1"."
 */
export function ensip25Key(registryChainId: number | bigint, registry: Address, agentId: bigint | string): string {
  const id = agentId.toString();
  if (id.includes("[") || id.includes("]")) throw new Error("agentId must not contain [ or ]");
  return `agent-registration[${encodeEvmInteropAddress(registryChainId, registry).toLowerCase()}][${id}]`;
}

export const ENSIP25_VALUE = "1";
