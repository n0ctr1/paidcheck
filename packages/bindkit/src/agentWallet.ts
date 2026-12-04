import type { Account, Hex } from "viem";
import {
  MAX_AGENT_WALLET_DEADLINE_SECONDS,
  agentWalletSetTypes,
  type AgentWalletSet,
  type Eip712Domain,
} from "@paidcheck/erc8004";

/**
 * Seller side: the new agent wallet signs AgentWalletSet. Runs on the seller's machine;
 * the key never leaves it. The registry accepts the signature only if
 * deadline <= block.timestamp + 5 minutes, so it is produced right before submission.
 */
export async function signAgentWallet(
  wallet: Account,
  domain: Eip712Domain,
  message: Omit<AgentWalletSet, "newWallet">,
): Promise<Hex> {
  if (!wallet.signTypedData) throw new Error("account cannot sign typed data");
  return wallet.signTypedData({
    domain,
    types: agentWalletSetTypes,
    primaryType: "AgentWalletSet",
    message: { ...message, newWallet: wallet.address },
  });
}

/** A deadline inside the registry's 5-minute window, measured from chain time. */
export function agentWalletDeadline(chainTimestamp: bigint, marginSeconds = 60n): bigint {
  return chainTimestamp + MAX_AGENT_WALLET_DEADLINE_SECONDS - marginSeconds;
}
