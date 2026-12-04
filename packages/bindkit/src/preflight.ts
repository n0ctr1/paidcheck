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
