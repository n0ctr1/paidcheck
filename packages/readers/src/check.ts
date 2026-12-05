/**
 * One payment requirement, checked end to end: read the identity at block B of its registry
 * chain, apply ERC-8478, the Hedera profile and the ENS checks, and return the report.
 * Every outcome can be re-derived by anyone from the same blocks; the report says which.
 */
import type { Address, Chain, PublicClient, Transport } from "viem";
import {
  checkEns,
  checkHederaPayee,
  checkPayee,
  identityFromRequirement,
  isHederaAccountId,
  payeeChain,
  tierOf,
  type EnsAnswer,
  type Erc8478Answer,
  type HederaAnswer,
  type PaymentRequirement,
  type Tier,
} from "@paidcheck/binding";
import { BOUND_KEY, readEns } from "./ens.js";
import { assetEvm, readHederaAccount } from "./hedera.js";
import { claimedEnsName } from "./registration.js";
import { readIdentity, type RegistryChain } from "./registry.js";

export interface CheckContext {
  registryChains: RegistryChain[];
  sepolia: PublicClient<Transport, Chain>;
  hederaMirrorUrl: string;
  /** Mirror node for hedera:mainnet payees (public, read-only). */
  hederaMainnetMirrorUrl?: string;
  now?: () => bigint;
}

export const HEDERA_MAINNET_MIRROR = "https://mainnet.mirrornode.hedera.com";

/** The mirror node of the payee's own network: a 0.0.x id names different accounts on each. */
export const mirrorFor = (ctx: CheckContext, network: string) =>
  network === "hedera:mainnet" ? (ctx.hederaMainnetMirrorUrl ?? HEDERA_MAINNET_MIRROR) : ctx.hederaMirrorUrl;

export interface CheckReport {
  resource: string;
  payTo: string;
  network: string;
  asset: string;
  amount: string | null;
  tier: Tier;
  outcomes: { erc8478: Erc8478Answer["outcome"]; hedera: HederaAnswer["outcome"]; ens: EnsAnswer["outcome"] | "not-read" };
  erc8478: Erc8478Answer;
  hedera: HederaAnswer;
  ens: (EnsAnswer & { bound: string | null }) | null;
  identity: { ens: string | null; registry: string | null; agentId: string | null; agentWallet: string | null };
  readAt: { chain: string; block: string }[];
  checkedAt: string;
}

export async function checkRequirement(ctx: CheckContext, requirement: PaymentRequirement, resourceUrl: string): Promise<CheckReport> {
  const now = ctx.now?.() ?? BigInt(Math.floor(Date.now() / 1000));
  const identity = identityFromRequirement(requirement);
  const read = identity ? await readIdentity(ctx.registryChains, identity).catch(() => null) : null;
  const reads = read?.reads ?? null;
  const erc8478 = await checkPayee({ requirement, resourceUrl, identity, now }, reads);

  // Hedera profile: payTo 0.0.x -> mirror node account.
  let account: Awaited<ReturnType<typeof readHederaAccount>> | undefined;
  if (isHederaAccountId(requirement.payTo)) account = await readHederaAccount(mirrorFor(ctx, requirement.network), requirement.payTo).catch(() => undefined);
  const hedera = identity
    ? checkHederaPayee(requirement, identity, reads?.agentWallet, reads?.agentWalletCode, account)
    : { outcome: "not-hedera" as const, account: null, evmAddress: null };

  // ENS: the name the registration file claims.
  const name = claimedEnsName(reads?.registration);
  const payeeEvm: Address | undefined = isHederaAccountId(requirement.payTo)
    ? (account?.evmAddress ?? undefined)
    : /^0x[0-9a-fA-F]{40}$/.test(requirement.payTo) ? (requirement.payTo as Address) : undefined;
  let ens: CheckReport["ens"] = null;
  let ensOutcome: CheckReport["outcomes"]["ens"] = "ens-unlinked";
  const readAt: CheckReport["readAt"] = reads ? [{ chain: `eip155:${identity!.chainId}`, block: reads.block.toString() }] : [];
  if (identity && name) {
    try {
      const ensReads = await readEns(ctx.sepolia, name, identity, payeeChain(requirement.network), payeeEvm);
      const a = await checkEns({ requirement, resourceUrl, identity, claimedName: name, payeeEvm, assetEvm: assetEvm(requirement.asset), now }, ensReads);
      ens = { ...a, bound: ensReads.texts[BOUND_KEY] || null };
      ensOutcome = a.outcome;
      readAt.push({ chain: `eip155:${ensReads.recordsChainId}`, block: ensReads.block.toString() });
    } catch {
      ensOutcome = "not-read";
    }
  }

  const outcomes = { erc8478: erc8478.outcome, hedera: hedera.outcome, ens: ensOutcome };
  return {
    resource: resourceUrl,
    payTo: requirement.payTo,
    network: requirement.network,
    asset: requirement.asset,
    amount: requirement.amount ?? null,
    tier: tierOf(outcomes),
    outcomes,
    erc8478,
    hedera,
    ens,
    identity: { ens: name ?? null, registry: erc8478.registry, agentId: erc8478.agentId, agentWallet: erc8478.agentWallet },
    readAt,
    checkedAt: new Date(Number(now) * 1000).toISOString(),
  };
}
