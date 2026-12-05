import { zeroAddress, type Address, type Chain, type PublicClient, type Transport } from "viem";
import { SEPOLIA_ENS_V2 } from "./addresses.js";
import { eTHRegistryAbi } from "./abis/ETHRegistry.js";

export interface Registration {
  /** Every label from .eth down is registered, owned and unexpired at the block. */
  active: boolean;
  /** Owner of the full name's own token (zero when unregistered or expired). */
  owner: Address;
  /** Expiry of the full name's own token, unix seconds (0 when unregistered). */
  expiry: bigint;
  /** First label that broke the chain, when not active. */
  brokenAt?: string;
}

/**
 * Whether a .eth name is registered right now, walking ENSv2 registries from the .eth registry
 * down (findOwner / findExpiry / getSubregistry per label, docs ensv2 "Registry").
 *
 * Needed because a resolver keeps answering for a name after the name is gone: "after a subname
 * expires or is unregistered the old text records still resolve, so check the registry state
 * too" (ENSv2 builders, ETHGlobal Agentic Markets). Records of a name that is not active vouch
 * for nothing.
 */
export async function registrationOf(pc: PublicClient<Transport, Chain>, name: string, blockNumber?: bigint): Promise<Registration> {
  const labels = name.toLowerCase().split(".");
  if (labels.pop() !== "eth" || labels.length === 0) throw new Error(`not a .eth name: ${name}`);
  const now = (await pc.getBlock(blockNumber === undefined ? {} : { blockNumber })).timestamp;
  let registry: Address = SEPOLIA_ENS_V2.ethRegistry;
  for (let i = labels.length - 1; i >= 0; i--) {
    const label = labels[i]!;
    const c = { address: registry, abi: eTHRegistryAbi, args: [label], blockNumber } as const;
    const [owner, expiry] = await Promise.all([
      pc.readContract({ ...c, functionName: "findOwner" }),
      pc.readContract({ ...c, functionName: "findExpiry" }),
    ]);
    const live = owner !== zeroAddress && BigInt(expiry) > now;
    if (i === 0) return { active: live, owner, expiry: BigInt(expiry), ...(live ? {} : { brokenAt: label }) };
    if (!live) return { active: false, owner: zeroAddress, expiry: 0n, brokenAt: label };
    registry = await pc.readContract({ ...c, functionName: "getSubregistry" });
    if (registry === zeroAddress) return { active: false, owner: zeroAddress, expiry: 0n, brokenAt: labels[i - 1] };
  }
  throw new Error("unreachable");
}
