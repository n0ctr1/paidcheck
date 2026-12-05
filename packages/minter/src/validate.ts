import { isAddress, isAddressEqual, isHex, recoverTypedDataAddress } from "viem";
import { consentDomain, consentTypes, namehash } from "@paidcheck/ens-v2";
import { HEDERA_TESTNET_CHAIN_ID, canBeAgentWallet, getMirrorAccount } from "@paidcheck/hedera";
import type { MintInput } from "./types.js";
import { MintInputError } from "./errors.js";

export { MintInputError };

const LABEL = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/;

/** Shape of an untrusted request body, without network access. */
export function assertMintInput(x: unknown): asserts x is MintInput {
  const i = x as Partial<MintInput> | null;
  if (!i || typeof i !== "object") throw new MintInputError("body must be a JSON object");
  if (typeof i.label !== "string" || !LABEL.test(i.label)) throw new MintInputError("label must be 3-63 chars of a-z, 0-9 and inner hyphens");
  if (typeof i.seller?.accountId !== "string" || !/^0\.0\.\d+$/.test(i.seller.accountId)) throw new MintInputError("seller.accountId must be 0.0.x");
  if (typeof i.seller.evm !== "string" || !isAddress(i.seller.evm)) throw new MintInputError("seller.evm must be an address");
  if (typeof i.endpoint !== "string" || !/^https:\/\/[^\s]+$/.test(i.endpoint) || i.endpoint.length > 300) throw new MintInputError("endpoint must be an https URL");
  if (typeof i.agentContext !== "string" || i.agentContext.length === 0 || i.agentContext.length > 2000) throw new MintInputError("agentContext must be 1-2000 chars");
  if (i.assets !== undefined && (!Array.isArray(i.assets) || i.assets.length === 0 || i.assets.length > 4
    || !i.assets.every((a) => typeof a === "string" && /^0\.0\.\d{1,12}$/.test(a)) || new Set(i.assets).size !== i.assets.length)) {
    throw new MintInputError("assets must be 1-4 distinct Hedera asset ids (0.0.0 = HBAR, or a token id)");
  }
  if (typeof i.consent?.expiresAt !== "string" || !/^\d{1,12}$/.test(i.consent.expiresAt) || !isHex(i.consent.signature)) {
    throw new MintInputError("consent must be { expiresAt, signature }");
  }
}

/**
 * Input for a new quote of an existing job. Once the job has sent any transaction, its stored
 * input is what is on chain (resolver records set in `initialize`, the registration file), so
 * it wins: a fresh ENSIP-28 consent from the seller is ignored in favour of the one already
 * in the resolver, and a request for different records is refused instead of minting a name
 * whose records cannot pass the binding check.
 */
export function requoteInput(stored: MintInput, incoming: MintInput, hasChainSteps: boolean): MintInput {
  if (!hasChainSteps) return incoming;
  const same = incoming.label === stored.label
    && incoming.seller.accountId === stored.seller.accountId
    && isAddressEqual(incoming.seller.evm, stored.seller.evm)
    && incoming.endpoint === stored.endpoint
    && incoming.agentContext === stored.agentContext
    && JSON.stringify(incoming.assets ?? null) === JSON.stringify(stored.assets ?? null);
  if (!same) {
    throw new MintInputError("this name already has on-chain steps with different records; keep the same endpoint and context, or use a new label");
  }
  return stored;
}

/** Checks everything that can be checked before spending gas. */
export async function validateInput(input: MintInput, parentName: string, recordsChainId: number, mirrorUrl: string) {
  assertMintInput(input);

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
