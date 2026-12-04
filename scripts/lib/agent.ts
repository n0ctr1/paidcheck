import type { Address, Chain, PublicClient, Transport } from "viem";
import { ENSIP25_VALUE, ensip25Key } from "@paidcheck/ens-v2";
import { ERC8004_TESTNET, decodeDataUri, ensNameOf, identityRegistryAbi, type RegistrationFile } from "@paidcheck/erc8004";
import { HEDERA_TESTNET_CHAIN_ID, type HederaPublicClient } from "@paidcheck/hedera";
import { resolveText } from "./ens.js";

export interface AgentLink {
  agentId: bigint;
  owner: Address;
  agentWallet: Address;
  file: RegistrationFile;
  /** registry -> name: the ENS name the registration file claims. */
  claimedName: string | undefined;
  /** registry -> name: the file lists this agent in `registrations`. */
  fileListsAgent: boolean;
  /** name -> registry: ENSIP-25 key and the value found on the claimed name. */
  ensip25Key: string;
  ensip25Value: string;
  /** Both directions agree. */
  linked: boolean;
}

/**
 * Reads the agent <-> ENS link both ways. All reads on Hedera go out in one tick, so the
 * batching client turns them into a single Multicall3 call.
 */
export async function readAgentLink(
  hedera: HederaPublicClient,
  sepolia: PublicClient<Transport, Chain>,
  agentId: bigint,
): Promise<AgentLink> {
  const registry = ERC8004_TESTNET.identityRegistry;
  const [owner, agentWallet, uri] = await Promise.all([
    hedera.readContract({ address: registry, abi: identityRegistryAbi, functionName: "ownerOf", args: [agentId] }),
    hedera.readContract({ address: registry, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [agentId] }),
    hedera.readContract({ address: registry, abi: identityRegistryAbi, functionName: "tokenURI", args: [agentId] }),
  ]);
  const file = decodeDataUri(uri);
  const claimedName = ensNameOf(file);
  const agentRegistry = `eip155:${HEDERA_TESTNET_CHAIN_ID}:${registry}`.toLowerCase();
  const fileListsAgent = file.registrations.some(
    (r) => BigInt(r.agentId) === agentId && r.agentRegistry.toLowerCase() === agentRegistry,
  );
  const key = ensip25Key(HEDERA_TESTNET_CHAIN_ID, registry, agentId);
  const value = claimedName ? await resolveText(sepolia, claimedName, key) : "";
  return {
    agentId,
    owner,
    agentWallet,
    file,
    claimedName,
    fileListsAgent,
    ensip25Key: key,
    ensip25Value: value,
    // ENSIP-25: "Any non-empty value" verifies; we write "1".
    linked: !!claimedName && fileListsAgent && value.length > 0 && value === ENSIP25_VALUE,
  };
}
