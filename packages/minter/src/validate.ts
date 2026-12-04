import { recoverTypedDataAddress, isAddressEqual } from "viem";
import { consentDomain, consentTypes, namehash } from "@paidcheck/ens-v2";
import { HEDERA_TESTNET_CHAIN_ID, canBeAgentWallet, getMirrorAccount } from "@paidcheck/hedera";
import type { MintInput } from "./types.js";
import { MintInputError } from "./errors.js";

export { MintInputError };

const LABEL = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/;

/** Checks everything that can be checked before spending gas. */
export async function validateInput(input: MintInput, parentName: string, recordsChainId: number, mirrorUrl: string) {
  if (!LABEL.test(input.label)) throw new MintInputError("label must be 3-63 chars of a-z, 0-9 and inner hyphens");
  if (!/^https:\/\/[^\s]+$/.test(input.endpoint)) throw new MintInputError("endpoint must be an https URL");
  if (input.agentContext.length === 0 || input.agentContext.length > 2000) throw new MintInputError("agentContext must be 1-2000 chars");

  const acct = await getMirrorAccount(mirrorUrl, input.seller.accountId);
  if (!acct) throw new MintInputError(`seller account ${input.seller.accountId} not found`);
  if (!canBeAgentWallet(acct) || acct.keyType !== "ECDSA_SECP256K1") {
    throw new MintInputError(`seller account ${acct.account} must be ECDSA_SECP256K1 with an EVM alias (got ${acct.keyType ?? "no key"})`);
  }
  if (!acct.evmAddress || !isAddressEqual(acct.evmAddress, input.seller.evm)) {
    throw new MintInputError(`seller evm ${input.seller.evm} is not the alias of ${acct.account}`);
  }

  const expiresAt = BigInt(input.consent.expiresAt);
  if (expiresAt <= BigInt(Math.floor(Date.now() / 1000)) + 86_400n) throw new MintInputError("consent must be valid for at least a day");
  const signer = await recoverTypedDataAddress({
    domain: consentDomain(recordsChainId),
    types: consentTypes,
    primaryType: "Consent",
    message: {
      node: namehash(`${input.label}.${parentName}`),
      accountChainId: BigInt(HEDERA_TESTNET_CHAIN_ID),
      account: input.seller.evm,
      expiresAt,
    },
    signature: input.consent.signature,
  });
  if (!isAddressEqual(signer, input.seller.evm)) throw new MintInputError("ENSIP-28 consent is not signed by the seller wallet");
}
