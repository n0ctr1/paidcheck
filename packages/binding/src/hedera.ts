/**
 * Hedera profile for ERC-8478 (paidcheck's extension; it never changes the ERC-8478 outcome).
 *
 * x402 pays a Hedera account written "0.0.x" on network "hedera:testnet", while ERC-8004 and
 * ENSIP-28 hold EVM addresses. Under ERC-8478 alone such a payee can only be bound by a
 * delegation, because rule 2(a) needs network to be the registry's chain or an eip155 network.
 * The profile applies "payTo = agent wallet" to a Hedera account when the mirror node shows
 * that the account's EVM alias is the agent wallet AND its current key is the ECDSA key that
 * address derives from: an alias survives a key rotation, so the alias alone does not prove
 * that the agent wallet's key still controls the account.
 */
import type { Address, Hex } from "viem";
import { hasContractCode, sameValue, type Identity, type PaymentRequirement } from "./erc8478.js";

/** CAIP-2 for Hedera in x402, and the chain id of each network's EVM layer. */
export const HEDERA_NETWORKS: Record<string, bigint> = { "hedera:mainnet": 295n, "hedera:testnet": 296n, "hedera:previewnet": 297n };

export type HederaOutcome = "verified-alias" | "alias-mismatch" | "not-hedera" | "not-read";

/** Mirror node facts about the payTo account. */
export interface HederaAccountReads {
  account: string;
  /** evm_address: the ECDSA alias, or a long-zero address. */
  evmAddress: Address | null;
  /** Address derived from the account's current key, when that key is ECDSA secp256k1. */
  keyAddress: Address | null;
}

export interface HederaAnswer {
  outcome: HederaOutcome;
  account: string | null;
  evmAddress: string | null;
}

/** EVM chain id a payment network settles on: eip155:N -> N, hedera:testnet -> 296. */
export function payeeChain(network: string): bigint | undefined {
  if (network in HEDERA_NETWORKS) return HEDERA_NETWORKS[network];
  const m = /^eip155:(\d+)$/.exec(network);
  return m ? BigInt(m[1]!) : undefined;
}

export const isHederaAccountId = (s: string) => /^0\.0\.\d+$/.test(s);

export function checkHederaPayee(
  req: PaymentRequirement, identity: Identity, agentWallet: Address | undefined, agentWalletCode: Hex | undefined,
  account: HederaAccountReads | null | undefined,
): HederaAnswer {
  const chain = HEDERA_NETWORKS[req.network];
  if (chain === undefined || !isHederaAccountId(req.payTo)) return { outcome: "not-hedera", account: null, evmAddress: null };
  if (account === undefined || agentWallet === undefined) return { outcome: "not-read", account: req.payTo, evmAddress: null };
  const base = { account: req.payTo, evmAddress: account?.evmAddress ?? null };
  if (!account || !account.evmAddress || !account.keyAddress) return { outcome: "alias-mismatch", ...base };
  const controlled = sameValue(account.evmAddress, agentWallet) && sameValue(account.keyAddress, agentWallet);
  if (!controlled) return { outcome: "alias-mismatch", ...base };
  // Same condition as 2(a): on another chain than the registry's, the agent wallet must be a
  // key-controlled address, not a contract.
  if (chain !== identity.chainId) {
    if (agentWalletCode === undefined) return { outcome: "not-read", ...base };
    if (hasContractCode(agentWalletCode)) return { outcome: "alias-mismatch", ...base };
  }
  return { outcome: "verified-alias", ...base };
}
