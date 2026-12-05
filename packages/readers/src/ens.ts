/** ENS records the I2-I5 checks need, read through UniversalResolverV2 at one Sepolia block. */
import type { Address, Chain, PublicClient, Transport } from "viem";
import { ensKeysFor, type EnsReads, type Identity } from "@paidcheck/binding";
import { PAYMENT_PREFERENCE_KEY, accountProofKey, accountsKey, registrationOf, resolveData, resolveText } from "@paidcheck/ens-v2";
import { withRetry } from "@paidcheck/hedera";

export const BOUND_KEY = "paidcheck:bound";

export async function readEns(
  pc: PublicClient<Transport, Chain>, name: string, identity: Identity, payeeChain: bigint | undefined, payeeEvm: Address | undefined,
): Promise<EnsReads> {
  const block = await withRetry(() => pc.getBlockNumber(), { what: "sepolia block" });
  const text = (k: string) => withRetry(() => resolveText(pc, name, k, block), { what: `text ${k}` });
  const data = (k: string) => withRetry(() => resolveData(pc, name, k, block), { what: `data ${k}` });
  const keys = [...ensKeysFor(identity), BOUND_KEY];
  const [registration, values, accounts, accountProof, paymentPreference] = await Promise.all([
    withRetry(() => registrationOf(pc, name, block), { what: `registration ${name}` }),
    Promise.all(keys.map(text)),
    payeeChain !== undefined ? data(accountsKey(payeeChain)) : Promise.resolve("0x" as const),
    payeeChain !== undefined && payeeEvm ? data(accountProofKey(payeeChain, payeeEvm)) : Promise.resolve("0x" as const),
    data(PAYMENT_PREFERENCE_KEY),
  ]);
  return {
    name,
    recordsChainId: pc.chain.id,
    block,
    texts: Object.fromEntries(keys.map((k, i) => [k, values[i]!])),
    accounts,
    accountProof,
    paymentPreference,
    registration: { active: registration.active, owner: registration.owner, expiry: registration.expiry },
  };
}
