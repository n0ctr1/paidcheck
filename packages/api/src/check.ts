/**
 * POST /check: paid payee check of one x402 payment requirement ($0.005 by default).
 *
 * Body: { "resourceUrl": "...", "requirement": <one accepts entry> }
 *    or { "url": "https://seller/resource" } to let paidcheck fetch the seller's 402 itself
 *       (then every accepts entry is checked).
 * Answer: { reports: [CheckReport + hcsRef] }.
 *
 * Order, as for /mint: x402 verifies the payment, the handler computes the reports, x402
 * settles; only after a successful settlement is the verdict written to HCS (hcsRef) and the
 * revenue line queued. The revenue line waits until the mirror node shows who paid.
 */
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import { formatUnits, submitOnce, type CheckEntry, type LedgerEntry, type SubmitIntent } from "@paidcheck/ledger";
import { errorMessage, paymentTag, payerFromSignedTransfer, type MinterContext } from "@paidcheck/minter";
import {
  X402ParseError,
  checkRequirement,
  fetchPaymentRequired,
  hederaRegistryChains,
  parsePaymentRequired,
  type CheckContext,
  type CheckReport,
} from "@paidcheck/readers";
import type { PaymentRequirement } from "@paidcheck/binding";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { Transaction } from "@hiero-ledger/sdk";
import { valueOf } from "./pricing.js";
import { attest } from "@paidcheck/tachi";
import type { LocalAccount } from "viem";

/**
 * $0.005 by default. Measured on Hedera testnet (Dec 2026): each paid check writes two HCS
 * messages (verdict and revenue line), about 0.0074 HBAR each, so roughly $0.0007 per check
 * at 0.05 USD/HBAR; at $0.001 the margin was under 10%.
 */
export const CHECK_PRICE_ATOMIC = BigInt(Math.round(Number(process.env.CHECK_PRICE_USD ?? "0.005") * 1e6));
const MAX_REQUIREMENTS = 4;

export interface CheckRecord {
  id: string;
  at: string;
  /** asset: the one paid in, USDC when absent (records before HBAR was accepted). */
  payment: { txId: string; payer: string; amountAtomic: string; asset?: string; settledTx?: string; payerConfirmed?: boolean };
  reports: CheckReport[];
  hcs: Record<string, SubmitIntent>;
  revenueDone?: boolean;
}

export class CheckStore {
  constructor(readonly dir: string) {}
  async save(r: CheckRecord) {
    await mkdir(this.dir, { recursive: true });
    const file = join(this.dir, `${r.id}.json`);
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(r, null, 2));
    await rename(tmp, file);
  }
  async all(): Promise<CheckRecord[]> {
    const files = await readdir(this.dir).catch(() => [] as string[]);
    return (await Promise.all(files.filter((f) => f.endsWith(".json")).map((f) => readFile(join(this.dir, f), "utf8").then(JSON.parse)))) as CheckRecord[];
  }
  async pending(): Promise<CheckRecord[]> {
    return (await this.all()).filter((r) => !r.revenueDone);
  }
}

export function checkContextFrom(ctx: MinterContext): CheckContext {
  return { registryChains: hederaRegistryChains(), sepolia: ctx.sepolia.pc, hederaMirrorUrl: ctx.mirrorUrl.replace(/\/$/, "") };
}

export class CheckInputError extends Error {}

/** Which requirements to check, from the request body. */
export async function requirementsFrom(body: unknown): Promise<{ resourceUrl: string; requirements: PaymentRequirement[] }> {
  const b = body as { url?: unknown; resourceUrl?: unknown; requirement?: unknown; paymentRequired?: unknown } | null;
  if (!b || typeof b !== "object") throw new CheckInputError("body must be a JSON object");
  try {
    if (b.paymentRequired !== undefined) {
      const pr = parsePaymentRequired(b.paymentRequired, typeof b.url === "string" ? b.url : undefined);
      return { resourceUrl: pr.resourceUrl, requirements: pr.accepts.slice(0, MAX_REQUIREMENTS) };
    }
    if (b.requirement !== undefined) {
      if (typeof b.resourceUrl !== "string") throw new CheckInputError("resourceUrl is required with requirement");
      const pr = parsePaymentRequired({ x402Version: 2, resource: { url: b.resourceUrl }, accepts: [b.requirement] });
      return { resourceUrl: pr.resourceUrl, requirements: pr.accepts };
    }
    if (typeof b.url === "string") {
      const pr = await fetchPaymentRequired(b.url);
      return { resourceUrl: pr.resourceUrl, requirements: pr.accepts.slice(0, MAX_REQUIREMENTS) };
    }
  } catch (e) {
    if (e instanceof X402ParseError || e instanceof CheckInputError) throw new CheckInputError(e.message);
    throw new CheckInputError(`could not read the seller's 402: ${errorMessage(e)}`);
  }
  throw new CheckInputError("give requirement + resourceUrl, paymentRequired, or url");
}

export function checkEntry(r: CheckReport, ref: string, k: string): CheckEntry {
  return {
    v: 1, k, t: "check", tier: r.tier, o: [r.outcomes.erc8478, r.outcomes.hedera, r.outcomes.ens],
    resource: r.resource.slice(0, 200), network: r.network, payTo: r.payTo,
    agent: r.identity.registry && r.identity.agentId ? `${r.identity.registry}#${r.identity.agentId}` : undefined,
    ens: r.identity.ens ?? undefined,
    at: r.readAt.map((x) => `${x.chain}@${x.block}`),
    ref,
  };
}

/**
 * Handler between x402 verify and settle: computes the reports and keeps them on the context.
 * With an attester, every bound report also carries a PayeeAttestation (packages/tachi): the
 * agent wallet as payee, the resource, the evidence hash and a 10-minute expiry, signed by
 * paidcheck's agent wallet, so a contract on another chain can refuse unbound payees.
 */
export function checkHandler(ctx: MinterContext, getCtx: () => CheckContext, attester?: LocalAccount) {
  let cctx: CheckContext | undefined;
  return async (c: Context) => {
    let input;
    try {
      input = await requirementsFrom(await c.req.json().catch(() => null));
    } catch (e) {
      return c.json({ error: errorMessage(e) }, 400);
    }
    cctx ??= getCtx();
    const reports = await Promise.all(input.requirements.map((r) => checkRequirement(cctx!, r, input.resourceUrl)));
    const header = c.req.header("payment-signature") ?? c.req.header("x-payment");
    const payload = header ? decodePaymentSignatureHeader(header) : null;
    const txB64 = (payload?.payload as { transaction?: string } | undefined)?.transaction;
    const txId = txB64 ? Transaction.fromBytes(Buffer.from(txB64, "base64")).transactionId?.toString() : undefined;
    const record: CheckRecord = {
      id: randomUUID(),
      at: new Date().toISOString(),
      payment: {
        txId: txId ?? "unknown",
        payer: (txB64 && payerFromSignedTransfer(txB64, payload?.accepted.asset ?? ctx.usdcTokenId)) || "unknown",
        amountAtomic: payload?.accepted.amount ?? CHECK_PRICE_ATOMIC.toString(),
        asset: payload?.accepted.asset ?? ctx.usdcTokenId,
      },
      reports,
      hcs: {},
    };
    // Attestations go into the record: the bookkeeping step rebuilds the answer from it.
    if (attester) record.reports = await Promise.all(reports.map(async (r) => {
      const attestation = await attest(attester, r).catch((e) => { console.error(`attestation: ${errorMessage(e)}`); return null; });
      return attestation ? { ...r, attestation } : r;
    }));
    c.set("checkRecord" as never, record as never);
    return c.json({ reports: record.reports });
  };
}

/** Revenue line once the mirror node shows the payment; retried by the sweep until written. */
const writingRevenue = new Set<string>();

/** One writer per check: the request path and the sweep each hold their own copy of the record. */
export async function writeCheckRevenue(ctx: MinterContext, store: CheckStore, r: CheckRecord) {
  if (writingRevenue.has(r.id)) return;
  writingRevenue.add(r.id);
  try {
    const fresh = (await store.all()).find((x) => x.id === r.id) ?? r;
    await writeCheckRevenueOnce(ctx, store, fresh);
  } finally {
    writingRevenue.delete(r.id);
  }
}

async function writeCheckRevenueOnce(ctx: MinterContext, store: CheckStore, r: CheckRecord) {
  if (r.revenueDone) return;
  if (!r.payment.payerConfirmed) {
    const seen = await ctx.payout.incoming(r.payment.settledTx ?? r.payment.txId, r.payment.asset);
    if (!seen) throw new Error(`check payment ${r.payment.txId} not visible yet`);
    r.payment.payer = seen.payer;
    r.payment.amountAtomic = seen.amountAtomic.toString();
    r.payment.payerConfirmed = true;
    await store.save(r);
  }
  const line: LedgerEntry = {
    v: 1, k: `check:${r.id}:revenue`, t: "revenue", tag: paymentTag(ctx, r.payment.payer), item: "check",
    ...(await valueOf(ctx, r.payment.asset ?? ctx.usdcTokenId, BigInt(r.payment.amountAtomic))),
    ref: r.payment.settledTx ?? r.payment.txId, from: r.payment.payer,
  };
  await submitOnce(ctx.hcs, ctx.topics.ledger, line, r.hcs[line.k], async (i) => {
    r.hcs[line.k] = i;
    await store.save(r);
  });
  r.revenueDone = true;
  await store.save(r);
}

/** After a successful settlement: verdicts on HCS (hcsRef in the answer), revenue queued. */
export async function afterCheckSettled(ctx: MinterContext, store: CheckStore, r: CheckRecord, settledTx: string) {
  r.payment.settledTx = settledTx;
  await store.save(r);
  const refs: string[] = [];
  for (const [i, report] of r.reports.entries()) {
    const k = `check:${r.id}:${i}`;
    const done = await submitOnce(ctx.hcs, ctx.topics.verdicts, checkEntry(report, settledTx, k), r.hcs[k], async (s) => {
      r.hcs[k] = s;
      await store.save(r);
    });
    refs.push(`${ctx.topics.verdicts}/${done.sequence}`);
  }
  void writeCheckRevenue(ctx, store, r).catch((e) => console.error(`check ${r.id} revenue: ${errorMessage(e)}`));
  return refs;
}
