/**
 * Reads ERC-8478 needs from an ERC-8004 identity registry, all at one block B:
 * ownerOf, getAgentWallet, agentURI (tokenURI), eth_getCode(agentWallet), and the latest
 * MetadataSet(agentId, "agentWallet") at or before B. Then fetches the registration file.
 *
 * Supported registry chains: Hedera (295/296), read through its JSON-RPC relay, with logs from
 * the mirror node (eth_getLogs on the relay is range-limited; the mirror node filters by topic
 * within 7-day windows, so the reader walks back window by window).
 */
import { BaseError, ContractFunctionRevertedError, encodeEventTopics, getAddress, hashTypedData, parseAbi, type Address, type Hex } from "viem";
import { delegationDomain, delegationTypes, typedDelegation, type Identity, type PayeeDelegation, type Reads } from "@paidcheck/binding";
import { identityRegistryAbi } from "@paidcheck/erc8004";
import { hederaPublicClient, withRetry, type HederaPublicClient } from "@paidcheck/hedera";
import { fetchRegistrationFile } from "./registration.js";

export interface RegistryChain {
  chainId: bigint;
  rpc: HederaPublicClient;
  mirrorUrl: string;
}

export function hederaRegistryChains(env = process.env): RegistryChain[] {
  const testnet: RegistryChain = {
    chainId: 296n,
    rpc: hederaPublicClient(env.HEDERA_RPC_URL?.trim() || "https://testnet.hashio.io/api"),
    mirrorUrl: (env.HEDERA_MIRROR_URL?.trim() || "https://testnet.mirrornode.hedera.com").replace(/\/$/, ""),
  };
  return [testnet];
}

const erc1271Abi = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);
const WEEK = 604_799n;
/** How far back to look for the wallet event: 52 windows of ~7 days. */
const MAX_WINDOWS = 52;

/** Latest MetadataSet(agentId, "agentWallet") at or before the block with timestamp `atTs`. */
export async function latestWalletEvent(
  mirrorUrl: string, registry: Address, agentId: bigint, atTs: bigint, atBlock: bigint,
): Promise<{ block: bigint; value: Hex } | null> {
  const [t0, t1, t2] = encodeEventTopics({ abi: identityRegistryAbi, eventName: "MetadataSet", args: { agentId, indexedMetadataKey: "agentWallet" } });
  let hi = atTs;
  for (let i = 0; i < MAX_WINDOWS; i++) {
    const lo = hi - WEEK;
    const url = `${mirrorUrl}/api/v1/contracts/${registry}/results/logs?topic0=${t0}&topic1=${t1}&topic2=${t2}`
      + `&timestamp=lte:${hi}.999999999&timestamp=gt:${lo}&order=desc&limit=25`;
    const d = await withRetry(async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`mirror logs HTTP ${res.status}`);
      return (await res.json()) as { logs: { block_number: number; data: Hex; index: number }[] };
    }, { what: "wallet event" });
    const hit = d.logs.filter((l) => BigInt(l.block_number) <= atBlock)
      .sort((a, b) => b.block_number - a.block_number || b.index - a.index)[0];
    if (hit) {
      // data = abi.encode(string metadataKey, bytes metadataValue)
      const value = decodeMetadataValue(hit.data);
      if (value === undefined) throw new Error("undecodable MetadataSet data");
      return { block: BigInt(hit.block_number), value };
    }
    hi = lo;
  }
  return null;
}

function decodeMetadataValue(data: Hex): Hex | undefined {
  const h = data.slice(2);
  const word = (i: number) => BigInt(`0x${h.slice(i * 64, i * 64 + 64) || "0"}`);
  const valueOffset = Number(word(1)) / 32;
  const len = Number(word(valueOffset));
  const start = (valueOffset + 1) * 64;
  if (h.length < start + len * 2) return undefined;
  return `0x${h.slice(start, start + len * 2)}`;
}

function isNonexistentToken(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  const revert = e.walk((x) => x instanceof ContractFunctionRevertedError);
  return revert instanceof ContractFunctionRevertedError;
}

/**
 * All reads for one identity at the chain's latest block. A failed read leaves its member
 * undefined so the checker reports not-read instead of guessing.
 */
export async function readIdentity(chains: RegistryChain[], identity: Identity): Promise<{ reads: Reads; agentUri?: string } | null> {
  const chain = chains.find((c) => c.chainId === identity.chainId);
  if (!chain) return null;
  const pc = chain.rpc;
  const block = await pc.getBlock({ blockTag: "latest" }).catch(() => null);
  if (!block?.number) return null;
  const B = block.number;
  const at = { blockNumber: B };
  const call = <T>(fn: () => Promise<T>) => withRetry(fn, { what: "registry read" });

  let owner: Address | null | undefined;
  try {
    owner = await call(() => pc.readContract({ address: identity.registry, abi: identityRegistryAbi, functionName: "ownerOf", args: [identity.agentId], ...at }));
  } catch (e) {
    owner = isNonexistentToken(e) ? null : undefined;
  }
  const reads: Reads = { block: B, owner, agentWallet: undefined, registration: undefined, agentWalletCode: undefined, walletEvent: undefined };
  if (!owner) return { reads };

  const [wallet, uri] = await Promise.all([
    call(() => pc.readContract({ address: identity.registry, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [identity.agentId], ...at })).catch(() => undefined),
    call(() => pc.readContract({ address: identity.registry, abi: identityRegistryAbi, functionName: "tokenURI", args: [identity.agentId], ...at })).catch(() => undefined),
  ]);
  reads.agentWallet = wallet ? getAddress(wallet) : undefined;
  const [registration, code, walletEvent] = await Promise.all([
    uri !== undefined ? fetchRegistrationFile(uri).catch(() => undefined) : Promise.resolve(undefined),
    reads.agentWallet ? call(() => pc.getCode({ address: reads.agentWallet!, ...at })).then((c) => c ?? "0x").catch(() => undefined) : Promise.resolve(undefined),
    latestWalletEvent(chain.mirrorUrl, identity.registry, identity.agentId, block.timestamp, B).catch(() => undefined),
  ]);
  reads.registration = registration;
  reads.agentWalletCode = code as Hex | undefined;
  reads.walletEvent = walletEvent;
  // ERC-1271 at B, used by rule "signature" only when the agent wallet has contract code.
  reads.isValidSignature = async (d: PayeeDelegation) => {
    const hash = hashTypedData({ domain: delegationDomain(identity), types: delegationTypes, primaryType: "PayeeDelegation", message: typedDelegation(d.message) });
    const magic = await pc.readContract({ address: reads.agentWallet!, abi: erc1271Abi, functionName: "isValidSignature", args: [hash, d.signature], ...at })
      .catch((e) => (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError) ? "0x00000000" : undefined));
    return magic === undefined ? undefined : magic.toLowerCase() === "0x1626ba7e";
  };
  return { reads, agentUri: uri };
}
