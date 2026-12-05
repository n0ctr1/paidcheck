import { isAddressEqual, type Address } from "viem";
import { canBeAgentWallet, getMirrorAccount, type MirrorAccount } from "@paidcheck/hedera";

export class NonEcdsaAccountError extends Error {}

/**
 * Refuses, before any payment, a seller account that cannot be an ERC-8004 agent wallet:
 * it must be ECDSA_SECP256K1 with a key-derived EVM alias equal to the local key's address.
 * (ED25519 accounts report a long-zero evm_address and cannot sign EIP-712.)
 */
export async function assertEcdsaSeller(mirrorUrl: string, accountId: string, keyAddress: Address): Promise<MirrorAccount> {
  const acct = await getMirrorAccount(mirrorUrl, accountId);
  if (!acct) throw new NonEcdsaAccountError(`account ${accountId} not found on the mirror node`);
  if (acct.keyType !== "ECDSA_SECP256K1" || !canBeAgentWallet(acct)) {
    throw new NonEcdsaAccountError(
      `account ${acct.account} has a ${acct.keyType ?? "missing"} key (evm_address ${acct.evmAddress ?? "none"}): ` +
        "paidcheck needs an ECDSA secp256k1 account with an EVM alias. Nothing was paid.",
    );
  }
  if (!acct.evmAddress || !isAddressEqual(acct.evmAddress, keyAddress)) {
    throw new NonEcdsaAccountError(`account ${acct.account} alias ${acct.evmAddress} is not the address of the local key ${keyAddress}`);
  }
  return acct;
}

/** Testnet USDC that pays for the mint (Circle's token on Hedera testnet). */
export const MINT_USDC = "0.0.429274";

/**
 * Refuses, before signing a payment, an account that cannot pay the quote: not associated with
 * USDC, or holding less than the quote. (The facilitator would answer only
 * "invalid_exact_hedera_payload_preflight_failed".)
 */
export async function assertCanPay(mirrorUrl: string, accountId: string, usd: string): Promise<void> {
  const res = await fetch(`${mirrorUrl.replace(/\/$/, "")}/api/v1/accounts/${accountId}/tokens?token.id=${MINT_USDC}`);
  if (!res.ok) return; // the facilitator still checks; do not block on a mirror hiccup
  const t = ((await res.json()) as { tokens?: { balance: number }[] }).tokens?.[0];
  const faucet = "testnet USDC: https://faucet.circle.com (Hedera testnet)";
  if (!t) throw new Error(`account ${accountId} is not associated with USDC ${MINT_USDC}; associate it and get ${faucet}. Nothing was paid.`);
  const have = t.balance / 1e6;
  if (have < Number(usd)) throw new Error(`account ${accountId} holds ${have} USDC, the mint costs ${usd}; get more ${faucet}. Nothing was paid.`);
}
