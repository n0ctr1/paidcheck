import type { Account, Hex } from "viem";
import { consentDomain, consentTypes, namehash } from "@paidcheck/ens-v2";
import { HEDERA_TESTNET_CHAIN_ID } from "@paidcheck/hedera";

/**
 * ENSIP-28 consent, signed by the seller's wallet: "this account belongs to <name>".
 * Domain chainId = the chain the name's records are on (Sepolia, 11155111).
 */
export async function signOwnedAccountConsent(
  wallet: Account,
  name: string,
  expiresAt: bigint,
  recordsChainId: number,
): Promise<Hex> {
  if (!wallet.signTypedData) throw new Error("account cannot sign typed data");
  return wallet.signTypedData({
    domain: consentDomain(recordsChainId),
    types: consentTypes,
    primaryType: "Consent",
    message: { node: namehash(name), accountChainId: BigInt(HEDERA_TESTNET_CHAIN_ID), account: wallet.address, expiresAt },
  });
}
