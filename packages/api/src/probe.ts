/**
 * POST /probe?url=<x402 resource>: a paid probe after payment (P1-P4).
 *
 * paidcheck buys from the seller itself, with its own Hedera account, and checks what
 * happened after the payment:
 *
 *   P1  exactly the amount in the 402 left paidcheck's account          (mirror node)
 *   P2  the seller answered 2xx within the timeout                       (HTTP)
 *   P3  replaying the same paid request made no second debit             (mirror node)
 *   P4  the money arrived at the payTo that the pre-payment check bound  (mirror node)
 *
 * It first runs the same pre-payment check as /check (I1-I5) and pays only a bound payee:
 * paidcheck follows its own rule, so a mismatch or unbound seller is reported with P1-P4
 * "not-run" and nothing is bought. With unbound=allow (the buyer's policy, as in the SDK) an
 * unbound payee is bought from too; a mismatch never is. A result with no data is "not-read", never "pass".
 *
 * Price (CLAUDE.md: "price of the service + 50%"), plus the /check price for the reads and
 * the HCS messages: amount * 1.5 + CHECK_PRICE. The buyer's payment settles before paidcheck
 * spends anything; the purchase is booked as a cost line (paidcheck paying for its own input).
 */
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import type { x402Client } from "@x402/core/client";
import { decodePaymentResponseHeader } from "@x402/core/http";
import { wrapFetchWithPayment } from "@x402/fetch";
import { formatUnits, submitOnce, type LedgerEntry, type ProbeEntry, type ProbeResult, type SubmitIntent } from "@paidcheck/ledger";
import { errorMessage, mirrorTxId, paymentTag, type MinterContext } from "@paidcheck/minter";
import { checkRequirement, fetchPaymentRequired, type CheckContext, type CheckReport } from "@paidcheck/readers";
import type { PaymentRequirement } from "@paidcheck/binding";
import { CHECK_PRICE_ATOMIC } from "./check.js";

export const PROBE_NETWORK = "hedera:testnet";
/** The most paidcheck will spend on one purchase (default $0.10). */
export const PROBE_MAX_ATOMIC = BigInt(Math.round(Number(process.env.PROBE_MAX_USD ?? "0.10") * 1e6));
export const PROBE_TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_SECONDS ?? 30) * 1000;

export const probePrice = (amountAtomic: bigint) => (amountAtomic * 3n + 1n) / 2n + CHECK_PRICE_ATOMIC;

export type ProbeChecks = { P1: ProbeResult; P2: ProbeResult; P3: ProbeResult; P4: ProbeResult };

export interface ProbeRecord {
  id: string;
  at: string;
  resourceUrl: string;
  /** The URL the buyer asked to probe; bought as given (resource.url may drop the query). */
  url?: string;
  requirement: PaymentRequirement;
  payment: { txId?: string; payer?: string; amountAtomic?: string; settledTx?: string; payerConfirmed?: boolean };
  report?: CheckReport;
  purchase?: { status?: number; ms?: number; tx?: string; error?: string; replayStatus?: number };
  checks?: ProbeChecks;
  /** Buy from an unbound payee too (the buyer's policy, as in the SDK); mismatch is never bought. */
  unbound?: "allow";
  notes?: string[];
  hcs: Record<string, SubmitIntent>;
  ref?: string;
  revenueDone?: boolean;
  costDone?: boolean;
}

export class ProbeStore {
  constructor(readonly dir: string) {}
  async save(r: ProbeRecord) {
    await mkdir(this.dir, { recursive: true });
    const file = join(this.dir, `${r.id}.json`);
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(r, null, 2));
    await rename(tmp, file);
  }
  async all(): Promise<ProbeRecord[]> {
    const files = await readdir(this.dir).catch(() => [] as string[]);
    return (await Promise.all(files.filter((f) => f.endsWith(".json")).map((f) => readFile(join(this.dir, f), "utf8").then(JSON.parse)))) as ProbeRecord[];
  }
}

/** One token transfer as the mirror node lists it. */
export interface TokenMove { token_id: string; account: string; amount: number }
export interface MirrorTx { transaction_id: string; result: string; consensus_timestamp: string; token_transfers?: TokenMove[] }

/**
 * P1, P3, P4 from mirror node data (pure, tested).
 * - purchase: the settled purchase transaction, or null if the mirror node does not show it.
 * - since: every transaction of paidcheck's account from just before the purchase until after the replay.
 */
export function evaluatePayment(p: {
  operator: string; payTo: string; token: string; amount: bigint; purchase: MirrorTx | null; since: MirrorTx[] | null;
}): Pick<ProbeChecks, "P1" | "P3" | "P4"> {
  if (!p.purchase || p.purchase.result !== "SUCCESS") return { P1: "not-read", P3: "not-read", P4: "not-read" };
  const moves = (p.purchase.token_transfers ?? []).filter((t) => t.token_id === p.token);
  const debit = moves.filter((t) => t.account === p.operator).reduce((a, t) => a + BigInt(t.amount), 0n);
  const credit = moves.filter((t) => t.account === p.payTo).reduce((a, t) => a + BigInt(t.amount), 0n);
  const P1: ProbeResult = debit === -p.amount ? "pass" : "fail";
  const P4: ProbeResult = credit === p.amount ? "pass" : "fail";
  let P3: ProbeResult = "not-read";
  if (p.since) {
    const payments = p.since.filter((t) => t.result === "SUCCESS" && (t.token_transfers ?? []).some(
      (m) => m.token_id === p.token && m.account === p.operator && m.amount < 0,
    ) && (t.token_transfers ?? []).some((m) => m.token_id === p.token && m.account === p.payTo && m.amount > 0));
    P3 = payments.length === 1 ? "pass" : payments.length > 1 ? "fail" : "not-read";
  }
  return { P1, P3, P4 };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function mirrorTx(mirror: string, txId: string): Promise<MirrorTx | null> {
  const res = await fetch(`${mirror}/api/v1/transactions/${mirrorTxId(txId)}`).catch(() => null);
  if (!res?.ok) return null;
  const d = (await res.json()) as { transactions: MirrorTx[] };
  return d.transactions.find((t) => t.result === "SUCCESS") ?? d.transactions[0] ?? null;
}

async function mirrorSince(mirror: string, account: string, fromSec: number): Promise<MirrorTx[] | null> {
  const res = await fetch(`${mirror}/api/v1/transactions?account.id=${account}&timestamp=gte:${fromSec}&order=asc&limit=100`).catch(() => null);
  if (!res?.ok) return null;
  return ((await res.json()) as { transactions: MirrorTx[] }).transactions;
}

/** The Hedera USDC entry of a seller's 402 answer that paidcheck can buy, or why not. */
export async function probeTarget(url: string, usdc: string): Promise<{ resourceUrl: string; requirement: PaymentRequirement }> {
  const pr = await fetchPaymentRequired(url);
  const requirement = pr.accepts.find((a) => a.network === PROBE_NETWORK && a.asset === usdc);
  if (!requirement?.amount) throw new Error(`the seller does not accept USDC (${usdc}) on ${PROBE_NETWORK}`);
  if (BigInt(requirement.amount ?? 0) > PROBE_MAX_ATOMIC) throw new Error(`the seller asks ${formatUnits(BigInt(requirement.amount ?? 0), 6)} USDC, over the probe limit of ${formatUnits(PROBE_MAX_ATOMIC, 6)}`);
  return { resourceUrl: pr.resourceUrl, requirement };
}

/** Buys once, replays once, reads the mirror node. Mutates and saves the record. */
export async function runProbe(ctx: MinterContext, cctx: CheckContext, client: x402Client, store: ProbeStore, r: ProbeRecord) {
  const mirror = ctx.mirrorUrl.replace(/\/$/, "");
  const req = r.requirement;
  r.report = await checkRequirement(cctx, req, r.resourceUrl);
  const payable = r.report.tier === "bound" || (r.report.tier === "unbound" && r.unbound === "allow");
  if (!payable) {
    r.checks = { P1: "not-run", P2: "not-run", P3: "not-run", P4: "not-run" };
    r.notes = [`not bought: the payee is ${r.report.tier}; paidcheck pays only bound payees${r.report.tier === "unbound" ? " (unbound=allow buys anyway)" : ""}`];
    await store.save(r);
    return;
  }

  // Keep the signed payment header so the same paid request can be replayed (P3).
  let paidHeader: string | null = null;
  const recording = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rq = new Request(input, init);
    paidHeader = rq.headers.get("payment-signature") ?? rq.headers.get("x-payment") ?? paidHeader;
    return fetch(rq);
  }) as typeof fetch;
  const pay = wrapFetchWithPayment(recording, client);

  const fromSec = Math.floor(Date.now() / 1000) - 5;
  const t0 = Date.now();
  let P2: ProbeResult = "fail";
  r.purchase = {};
  if (r.report.tier === "unbound") r.notes = ["payee unbound: bought on request (unbound=allow); P4 checks the payTo of the 402, which no identity vouches for"];
  try {
    const res = await pay(r.url ?? r.resourceUrl, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    r.purchase.status = res.status;
    r.purchase.ms = Date.now() - t0;
    const h = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
    const settle = h ? decodePaymentResponseHeader(h) : null;
    if (settle?.success) r.purchase.tx = settle.transaction;
    await res.arrayBuffer().catch(() => undefined);
    P2 = res.ok && r.purchase.ms <= PROBE_TIMEOUT_MS ? "pass" : "fail";
  } catch (e) {
    r.purchase.error = errorMessage(e).slice(0, 300);
    r.purchase.ms = Date.now() - t0;
  }
  await store.save(r);

  // P3: the same signed payment again must not move money a second time.
  if (paidHeader) {
    const again = await fetch(r.url ?? r.resourceUrl, {
      headers: { "PAYMENT-SIGNATURE": paidHeader }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    }).catch(() => null);
    r.purchase.replayStatus = again?.status;
    await again?.arrayBuffer().catch(() => undefined);
  }

  // The mirror node lags consensus by a few seconds.
  let purchase: MirrorTx | null = null;
  let since: MirrorTx[] | null = null;
  for (let i = 0; i < 8; i++) {
    await sleep(i === 0 ? 6_000 : 4_000);
    purchase = r.purchase.tx ? await mirrorTx(mirror, r.purchase.tx) : null;
    since = await mirrorSince(mirror, ctx.operatorAccountId, fromSec);
    if (purchase || !r.purchase.tx) break;
  }
  r.checks = {
    P2,
    ...evaluatePayment({ operator: ctx.operatorAccountId, payTo: req.payTo, token: ctx.usdcTokenId, amount: BigInt(req.amount ?? 0), purchase, since }),
  };
  if (!r.purchase.tx) r.notes = [...(r.notes ?? []), "no settlement reported by the seller"];
  await store.save(r);
}

export function probeEntry(r: ProbeRecord, k: string): ProbeEntry {
  return {
    v: 1, k, t: "probe", tier: r.report?.tier ?? "not-read", resource: r.resourceUrl.slice(0, 200), payTo: r.requirement.payTo,
    amount: r.requirement.amount ?? "0", p: r.checks ?? { P1: "not-read", P2: "not-read", P3: "not-read", P4: "not-read" },
    ms: r.purchase?.ms, buy: r.purchase?.tx, ref: r.payment.settledTx ?? r.payment.txId ?? "unknown",
  };
}

/** Revenue (the buyer's payment) and cost (paidcheck's purchase) lines; retried by the sweep. */
const writing = new Set<string>();

/**
 * Revenue and cost lines of one probe, never twice at once: the request path and the sweep
 * can both get here, each with its own copy of the record.
 */
export async function writeProbeLines(ctx: MinterContext, store: ProbeStore, r: ProbeRecord) {
  if (writing.has(r.id)) return;
  writing.add(r.id);
  try {
    const fresh = (await store.all()).find((x) => x.id === r.id) ?? r;
    await writeProbeLinesOnce(ctx, store, fresh);
  } finally {
    writing.delete(r.id);
  }
}

async function writeProbeLinesOnce(ctx: MinterContext, store: ProbeStore, r: ProbeRecord) {
  const save = (k: string) => async (i: SubmitIntent) => { r.hcs[k] = i; await store.save(r); };
  if (!r.revenueDone && r.payment.settledTx) {
    if (!r.payment.payerConfirmed) {
      const seen = await ctx.payout.incoming(r.payment.settledTx);
      if (!seen) throw new Error(`probe payment ${r.payment.settledTx} not visible yet`);
      r.payment.payer = seen.payer;
      r.payment.amountAtomic = seen.amountAtomic.toString();
      r.payment.payerConfirmed = true;
      await store.save(r);
    }
    const amount = formatUnits(BigInt(r.payment.amountAtomic!), 6);
    const line: LedgerEntry = {
      v: 1, k: `probe:${r.id}:revenue`, t: "revenue", tag: paymentTag(ctx, r.payment.payer!), item: "probe",
      amt: amount, unit: "USDC", usd: amount, ref: r.payment.settledTx, from: r.payment.payer,
    };
    await submitOnce(ctx.hcs, ctx.topics.ledger, line, r.hcs[line.k], save(line.k));
    r.revenueDone = true;
    await store.save(r);
  }
  if (!r.costDone && r.purchase?.tx) {
    const amount = formatUnits(BigInt(r.requirement.amount ?? 0), 6);
    // Buying from paidcheck's own test seller is test traffic, not a real input cost.
    const tag = ctx.fixturePayers.has(r.requirement.payTo) ? "fixture" : "operational";
    const line: LedgerEntry = {
      v: 1, k: `probe:${r.id}:purchase`, t: "cost", tag, item: "probe.purchase",
      amt: amount, unit: "USDC", usd: amount, ref: r.purchase.tx, from: r.requirement.payTo,
    };
    await submitOnce(ctx.hcs, ctx.topics.ledger, line, r.hcs[line.k], save(line.k));
    r.costDone = true;
    await store.save(r);
  }
}

export function publicProbe(r: ProbeRecord) {
  return {
    id: r.id, resource: r.resourceUrl, payTo: r.requirement.payTo, amount: r.requirement.amount, asset: r.requirement.asset,
    tier: r.report?.tier ?? "not-read", outcomes: r.report?.outcomes ?? null, identity: r.report?.identity ?? null,
    readAt: r.report?.readAt ?? [], checks: r.checks, purchase: r.purchase ?? null, notes: r.notes ?? [], hcsRef: r.ref ?? null,
  };
}

/** The target, from ?url= or a JSON body { "url": ... } (catalog clients send the body). */
export async function probeUrlOf(c: Context): Promise<string | undefined> {
  const q = c.req.query("url");
  if (q) return q;
  const body = (await c.req.json().catch(() => null)) as { url?: unknown } | null;
  return typeof body?.url === "string" ? body.url : undefined;
}

/**
 * Mounts POST /probe. `paid` is the x402 middleware (with a "POST /probe" route priced from the
 * target cached here); the probe runs only after the buyer's payment settled.
 */
export function mountProbe(app: import("hono").Hono, ctx: MinterContext, opts: {
  paid: MiddlewareHandler; getCheckCtx: () => CheckContext; client: x402Client; store: ProbeStore;
  targets: Map<string, { at: number; resourceUrl: string; requirement: PaymentRequirement }>;
}) {
  /** Before payment: read the seller's 402, so the price is known and bad targets cost nothing. */
  const target: MiddlewareHandler = async (c, next) => {
    const url = await probeUrlOf(c);
    if (!url || !/^https:\/\//.test(url)) return c.json({ error: "give ?url=<https x402 resource>" }, 400);
    const hit = opts.targets.get(url);
    c.set("probeUrl" as never, url as never);
    if (!hit || Date.now() - hit.at > 120_000) {
      try {
        opts.targets.set(url, { at: Date.now(), ...(await probeTarget(url, ctx.usdcTokenId)) });
      } catch (e) {
        return c.json({ error: errorMessage(e) }, 400);
      }
    }
    await next();
  };

  const after: MiddlewareHandler = async (c, next) => {
    await next();
    const r = c.get("probeRecord" as never) as ProbeRecord | undefined;
    const header = c.res.headers.get("PAYMENT-RESPONSE") ?? c.res.headers.get("X-PAYMENT-RESPONSE");
    const settle = header ? decodePaymentResponseHeader(header) : null;
    if (!r || c.res.status >= 300 || !settle?.success) return;
    r.payment.settledTx = settle.transaction;
    await opts.store.save(r);
    try {
      await runProbe(ctx, opts.getCheckCtx(), opts.client, opts.store, r);
    } catch (e) {
      r.notes = [...(r.notes ?? []), `probe error: ${errorMessage(e).slice(0, 200)}`];
      await opts.store.save(r);
    }
    try {
      const k = `probe:${r.id}`;
      const done = await submitOnce(ctx.hcs, ctx.topics.verdicts, probeEntry(r, k), r.hcs[k], async (s) => { r.hcs[k] = s; await opts.store.save(r); });
      r.ref = `${ctx.topics.verdicts}/${done.sequence}`;
      await opts.store.save(r);
    } catch (e) {
      console.error(`probe ${r.id} verdict: ${errorMessage(e)}`);
    }
    void writeProbeLines(ctx, opts.store, r).catch((e) => console.error(`probe ${r.id} lines: ${errorMessage(e)}`));
    c.res = new Response(JSON.stringify({ probe: publicProbe(r), payment: settle.transaction }), { status: 200, headers: c.res.headers });
  };

  app.use("/probe", target, after, opts.paid);
  app.post("/probe", async (c: Context) => {
    const t = opts.targets.get(c.get("probeUrl" as never) as string)!;
    const body = (await c.req.json().catch(() => null)) as { unbound?: unknown } | null;
    const unbound = c.req.query("unbound") === "allow" || body?.unbound === "allow" ? "allow" as const : undefined;
    const r: ProbeRecord = { id: randomUUID(), at: new Date().toISOString(), resourceUrl: t.resourceUrl, url: c.get("probeUrl" as never) as string, requirement: t.requirement, unbound, payment: {}, hcs: {} };
    c.set("probeRecord" as never, r as never);
    return c.json({ accepted: true });
  });
}
