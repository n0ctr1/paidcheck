/**
 * Mirror node facts about a Hedera account for the Hedera profile: its EVM alias and the
 * address its current key derives to (ECDSA secp256k1 only; ED25519 and key lists give none).
 */
import { secp256k1 } from "@noble/curves/secp256k1";
import { getAddress, type Address } from "viem";
import { publicKeyToAddress } from "viem/accounts";
import type { HederaAccountReads } from "@paidcheck/binding";
import { entityEvmAddress, isLongZeroAddress, withRetry } from "@paidcheck/hedera";

export function ecdsaKeyAddress(compressedHex: string): Address | null {
  try {
    const point = secp256k1.ProjectivePoint.fromHex(compressedHex.replace(/^0x/, ""));
    return publicKeyToAddress(`0x${point.toHex(false)}`);
  } catch {
    return null;
  }
}

/** null when the account does not exist; throws when the mirror node cannot be read. */
export async function readHederaAccount(mirrorUrl: string, accountId: string): Promise<HederaAccountReads | null> {
  return withRetry(async () => {
    const res = await fetch(`${mirrorUrl}/api/v1/accounts/${accountId}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`mirror account HTTP ${res.status}`);
    const d = (await res.json()) as { account: string; evm_address: string | null; key: { _type: string; key: string } | null };
    const evm = d.evm_address ? getAddress(d.evm_address) : null;
    return {
      account: d.account,
      evmAddress: evm && !isLongZeroAddress(evm) ? evm : null,
      keyAddress: d.key?._type === "ECDSA_SECP256K1" ? ecdsaKeyAddress(d.key.key) : null,
    };
  }, { what: `mirror account ${accountId}` });
}

/** EVM form of a requirement's asset: a Hedera token id maps to its long-zero address. */
export function assetEvm(asset: string): Address | undefined {
  if (/^0\.0\.\d+$/.test(asset)) return entityEvmAddress(asset);
  return /^0x[0-9a-fA-F]{40}$/.test(asset) ? getAddress(asset) : undefined;
}
