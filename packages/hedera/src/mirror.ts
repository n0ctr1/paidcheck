import { getAddress, type Address } from "viem";
import { withRetry } from "./retry.js";

export type KeyType = "ECDSA_SECP256K1" | "ED25519" | "ProtobufEncoded" | null;

export interface MirrorAccount {
  account: string;
  evmAddress: Address | null;
  keyType: KeyType;
  balanceTinybar: bigint;
}

/**
 * GET /api/v1/accounts/{idOrAliasOrEvmAddress}
 * (docs.hedera.com/api-reference/accounts/get-account-by-alias-id-or-evm-address).
 * Returns null on 404.
 */
export async function getMirrorAccount(mirrorUrl: string, idOrEvm: string): Promise<MirrorAccount | null> {
  return withRetry(async () => {
    const res = await fetch(`${mirrorUrl.replace(/\/$/, "")}/api/v1/accounts/${idOrEvm}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`mirror node HTTP ${res.status}`);
    const d = (await res.json()) as {
      account: string;
      evm_address: string | null;
      key: { _type: KeyType } | null;
      balance: { balance: number };
    };
    return {
      account: d.account,
      evmAddress: d.evm_address ? getAddress(d.evm_address) : null,
      keyType: d.key?._type ?? null,
      balanceTinybar: BigInt(d.balance.balance),
    };
  }, { what: `mirror account ${idOrEvm}` });
}

/** A long-zero address is the account number left-padded to 20 bytes (docs.hedera.com/evm/development/accounts). */
export function isLongZeroAddress(address: Address): boolean {
  return /^0x0{24}[0-9a-f]{16}$/i.test(address);
}

/**
 * Whether an account's EVM address can serve as an ERC-8004 agent wallet.
 * Rule (verified 2026-12-03, see the project's spec corrections):
 * - ECDSA_SECP256K1 key with a key-derived EVM address: yes (ecrecover yields that address);
 * - hollow account (no key yet, EVM alias set): yes, it becomes ECDSA on its first transaction;
 * - ED25519: no. The mirror node reports a long-zero evm_address, e.g. 0.0.11720957 ->
 *   0x0000000000000000000000000000000000b2d8fd, and there is no ECDSA key to recover.
 */
export function canBeAgentWallet(a: MirrorAccount): boolean {
  if (!a.evmAddress || isLongZeroAddress(a.evmAddress)) return false;
  return a.keyType === "ECDSA_SECP256K1" || a.keyType === null;
}
