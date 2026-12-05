/**
 * POST /probe?url=<x402 resource>: a paid probe after payment (P1-P4).
 *
 * paidcheck buys from the seller itself, with its own Hedera account, and checks what
 * happened after the payment:
 *
 *   P1  exactly the amount in the 402 left paidcheck's account          (mirror node)
 *   P2  the seller answered 2xx within the timeout                       (HTTP)
 *   P3  a retry with the same Idempotency-Key, paid afresh if the seller asks,
 *       made no second debit                                             (mirror node)
 *   P4  the money arrived at the payTo that the pre-payment check bound  (mirror node)
 *
 * It first runs the same pre-payment check as /check (I1-I5) and pays only a bound payee:
 * paidcheck follows its own rule, so a mismatch or unbound seller is reported with P1-P4
 * "not-run" and nothing is bought. With unbound=allow (the buyer's policy, as in the SDK) an
 * unbound payee is bought from too; a mismatch never is. A result with no data is "not-read", never "pass".
 *
 * P3 is the retry a real client makes after a lost response: same request, same
 * Idempotency-Key, and a fresh payment if the seller issues a new 402. Replaying the same signed
 * payment proves nothing on Hedera (a transaction id settles once), so it is not used. The
 * method follows Shopper (ETHGlobal Agentic Markets), which tests sellers the same way.
 *
 * Price: the service bought up to twice (purchase + retry), plus 50% of its price, plus the
 * /check price for the reads and the HCS messages: amount * 2.5 + CHECK_PRICE. A seller that
 * double-charges costs paidcheck the second payment; the price covers it. The buyer's payment settles before paidcheck
 * spends anything; the purchase is booked as a cost line (paidcheck paying for its own input).
 */
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import type { x402Client } from "@x402/core/client";
import { decodePaymentResponseHeader, decodePaymentSignatureHeader } from "@x402/core/http";
import { wrapFetchWithPayment } from "@x402/fetch";
import { formatUnits, submitOnce, toUsd, type LedgerEntry, type ProbeEntry, type ProbeResult, type SubmitIntent } from "@paidcheck/ledger";
import { currentPrices, errorMessage, mirrorTxId, paymentTag, type MinterContext } from "@paidcheck/minter";
import { checkRequirement, fetchPaymentRequired, type CheckContext, type CheckReport } from "@paidcheck/readers";
import type { PaymentRequirement } from "@paidcheck/binding";
import { CHECK_PRICE_ATOMIC } from "./check.js";
import { hbarRate, usdAtomicOfTinybar, valueOf } from "./pricing.js";

export const PROBE_NETWORK = "hedera:testnet";
/** The most paidcheck will spend on one purchase (default $0.10). */
export const PROBE_MAX_ATOMIC = BigInt(Math.round(Number(process.env.PROBE_MAX_USD ?? "0.10") * 1e6));
export const PROBE_TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_SECONDS ?? 30) * 1000;

export const PROBE_RETRY_DELAY_MS = 5_000;

/** Most HBAR one probe purchase may cost (the client cap; probeTarget checks the USD value first). */
export const PROBE_MAX_TINYBAR = BigInt(Math.round(Number(process.env.PROBE_MAX_HBAR ?? "2.5") * 1e8));

/**
 * Payment policy of paidcheck's buying client: the same choice as probeTarget (USDC on Hedera
 * testnet, else HBAR), each under its cap, so the asset paid is the asset checked by P1-P4.
 */
export function probePolicy(usdc: string) {
  return (_v: number, reqs: { network: string; asset: string; amount: string }[]) => {
    const under = (r: { asset: string; amount: string }, cap: bigint) => BigInt(r.amount) <= cap;
    const u = reqs.filter((r) => r.network === PROBE_NETWORK && r.asset === usdc && under(r, PROBE_MAX_ATOMIC));
    if (u.length) return u;
    return reqs.filter((r) => r.network === PROBE_NETWORK && r.asset === HBAR && under(r, PROBE_MAX_TINYBAR));
  };
}

export interface ProbeTarget { at: number; resourceUrl: string; requirement: PaymentRequirement; usdAtomic: bigint }

/** Price of a probe in micro-USD, from the seller's price in micro-USD. */
export const probePrice = (amountAtomic: bigint) => (amountAtomic * 5n + 1n) / 2n + CHECK_PRICE_ATOMIC;

export type ProbeChecks = { P1: ProbeResult; P2: ProbeResult; P3: ProbeResult; P4: ProbeResult };

export interface ProbeRecord {
  id: string;
  at: string;
  resourceUrl: string;
  /** The URL the buyer asked to probe; bought as given (resource.url may drop the query). */
  url?: string;
  requirement: PaymentRequirement;
  /** asset: the one the buyer paid paidcheck in, USDC when absent. */
  payment: { txId?: string; payer?: string; amountAtomic?: string; asset?: string; settledTx?: string; payerConfirmed?: boolean };
  report?: CheckReport;
  purchase?: { status?: number; ms?: number; tx?: string; error?: string; retryStatus?: number; retryPaid?: boolean; retryReplayed?: boolean; retryTx?: string };
  checks?: ProbeChecks;
  /** Buy from an unbound payee too (the buyer's policy, as in the SDK); mismatch is never bought. */
  unbound?: "allow";
  /** How to request the resource, when not a plain GET. */
  request?: { method: "POST"; body: string };
  /** Who ordered it when no buyer paid: "board" (paidcheck's own payee board). */
  for?: "board";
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
export interface MirrorTx {
  transaction_id: string; result: string; consensus_timestamp: string; token_transfers?: TokenMove[];
  /** HBAR moves, tinybar (includes network fees of the payer, which is the facilitator in x402). */
  transfers?: { account: string; amount: number }[];
}

/** HBAR on Hedera x402 is asset "0.0.0" (tinybar). */
export const HBAR = "0.0.0";
const movesOf = (t: MirrorTx, token: string): { account: string; amount: number }[] =>
  token === HBAR ? (t.transfers ?? []) : (t.token_transfers ?? []).filter((m) => m.token_id === token);

/**
 * P1, P3, P4 from mirror node data (pure, tested).
 * - purchase: the settled purchase transaction, or null if the mirror node does not show it.
 * - since: every transaction of paidcheck's account from just before the purchase until after the retry.
 */
export function evaluatePayment(p: {
  operator: string; payTo: string; token: string; amount: bigint; purchase: MirrorTx | null; since: MirrorTx[] | null;
}): Pick<ProbeChecks, "P1" | "P3" | "P4"> {
  if (!p.purchase || p.purchase.result !== "SUCCESS") return { P1: "not-read", P3: "not-read", P4: "not-read" };
  const moves = movesOf(p.purchase, p.token);
  const debit = moves.filter((t) => t.account === p.operator).reduce((a, t) => a + BigInt(t.amount), 0n);
  const credit = moves.filter((t) => t.account === p.payTo).reduce((a, t) => a + BigInt(t.amount), 0n);
  const P1: ProbeResult = debit === -p.amount ? "pass" : "fail";
  const P4: ProbeResult = credit === p.amount ? "pass" : "fail";
  let P3: ProbeResult = "not-read";
  if (p.since) {
    const payments = paymentsTo(p.since, p.token, p.operator, p.payTo);
    P3 = payments.length === 1 ? "pass" : payments.length > 1 ? "fail" : "not-read";
  }
  return { P1, P3, P4 };
}

/** Successful token payments from operator to payTo among `txs`. */
export function paymentsTo(txs: MirrorTx[], token: string, operator: string, payTo: string): MirrorTx[] {
  return txs.filter((t) => t.result === "SUCCESS"
    && movesOf(t, token).some((m) => m.account === operator && m.amount < 0)
    && movesOf(t, token).some((m) => m.account === payTo && m.amount > 0));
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

/**
 * The Hedera entry of a seller's 402 answer that paidcheck can buy (USDC first, else HBAR), its
 * value in micro-USD, or why not.
 */
export async function probeTarget(url: string, usdc: string, rate: () => Promise<import("@paidcheck/ledger").PriceRef>): Promise<{ resourceUrl: string; requirement: PaymentRequirement; usdAtomic: bigint }> {
  const pr = await fetchPaymentRequired(url);
  const ours = (asset: string) => pr.accepts.find((a) => a.network === PROBE_NETWORK && a.asset === asset && a.amount);
  const requirement = ours(usdc) ?? ours(HBAR);
  if (!requirement) throw new Error(`the seller accepts neither USDC (${usdc}) nor HBAR on ${PROBE_NETWORK}`);
  const amount = BigInt(requirement.amount ?? 0);
  const usdAtomic = requirement.asset === HBAR ? usdAtomicOfTinybar(amount, await rate()) : amount;
  if (usdAtomic > PROBE_MAX_ATOMIC) throw new Error(`the seller asks $${formatUnits(usdAtomic, 6)}, over the probe limit of $${formatUnits(PROBE_MAX_ATOMIC, 6)}`);
  return { resourceUrl: pr.resourceUrl, requirement, usdAtomic };
}

const requestInit = (r: ProbeRecord, idemKey: string): RequestInit => ({
  method: r.request?.method ?? "GET",
  headers: { "Idempotency-Key": idemKey, ...(r.request ? { "content-type": "application/json" } : {}) },
  ...(r.request ? { body: r.request.body } : {}),
  signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
});

/** Buys once, retries once with the same Idempotency-Key, reads the mirror node. Mutates and saves the record. */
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

  // Count payment signatures: the retry (P3) tells whether the seller asked for a new payment.
  let signed = 0;
  const counting = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rq = new Request(input, init);
    if (rq.headers.get("payment-signature") ?? rq.headers.get("x-payment")) signed++;
    return fetch(rq);
  }) as typeof fetch;
  const pay = wrapFetchWithPayment(counting, client);
  const idemKey = `paidcheck-probe-${r.id}`;

  const fromSec = Math.floor(Date.now() / 1000) - 5;
  const t0 = Date.now();
  let P2: ProbeResult = "fail";
  r.purchase = {};
  if (r.report.tier === "unbound") r.notes = ["payee unbound: bought on request (unbound=allow); P4 checks the payTo of the 402, which no identity vouches for"];
  try {
    const res = await pay(r.url ?? r.resourceUrl, requestInit(r, idemKey));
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
  // paidcheck could not even sign a payment (its own client refused): nothing was tested, and
  // nothing may be said about the seller.
  if (!r.purchase.tx && signed === 0) {
    r.checks = { P1: "not-run", P2: "not-run", P3: "not-run", P4: "not-run" };
    r.notes = [...(r.notes ?? []), r.purchase.status !== undefined
      ? `the seller answered ${r.purchase.status} before asking for payment; nothing was paid or tested`
      : "paidcheck could not pay (client side); the seller was not tested"];
    await store.save(r);
    return;
  }
  await store.save(r);

  // P3: the retry a client makes after a lost response. Same request, same key; a new 402 is
  // paid, so a seller that charges twice shows a second debit on the mirror node.
  if (r.purchase.tx) {
    // A client retries a lost response after a moment, not in the same instant (and sellers
    // rate-limit back-to-back calls).
    await sleep(PROBE_RETRY_DELAY_MS);
    const before = signed;
    try {
      const again = await pay(r.url ?? r.resourceUrl, requestInit(r, idemKey));
      r.purchase.retryStatus = again.status;
      r.purchase.retryPaid = signed > before;
      r.purchase.retryReplayed = again.headers.get("Idempotent-Replayed") === "true";
      await again.arrayBuffer().catch(() => undefined);
    } catch (e) {
      r.purchase.retryPaid = signed > before;
      r.notes = [...(r.notes ?? []), `retry failed: ${errorMessage(e).slice(0, 200)}`];
    }
    if (r.purchase.retryPaid) r.notes = [...(r.notes ?? []), "the retry got a new 402 and signed a new payment; P3 reads whether it settled"];
    await store.save(r);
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
  const paid = evaluatePayment({ operator: ctx.operatorAccountId, payTo: req.payTo, token: req.asset, amount: BigInt(req.amount ?? 0), purchase, since });
  // P3 needs a retry that got an answer (the first one replayed, or a 2xx). A refused retry
  // (429, 5xx, timeout) says nothing about double charging unless money moved twice.
  const retried = r.purchase.retryReplayed || (r.purchase.retryStatus !== undefined && r.purchase.retryStatus < 300);
  if (paid.P3 === "pass" && !retried) {
    paid.P3 = "not-read";
    r.notes = [...(r.notes ?? []), `retry not answered (${r.purchase.retryStatus ?? "no response"}): P3 not read`];
  }
  r.checks = { P2, ...paid };
  // A retry that was charged is a second purchase: keep its transaction for the ledger.
  if (since && r.purchase.tx) {
    const first = mirrorTxId(r.purchase.tx);
    const extra = paymentsTo(since, req.asset, ctx.operatorAccountId, req.payTo).filter((t) => t.transaction_id !== first);
    if (extra[0]) r.purchase.retryTx = extra[0].transaction_id.replace(/^(\d+\.\d+\.\d+)-(\d+)-(\d+)$/, "$1@$2.$3");
  }
  if (!r.purchase.tx) r.notes = [...(r.notes ?? []), "no settlement reported by the seller"];
  await store.save(r);
}

export function probeEntry(r: ProbeRecord, k: string): ProbeEntry {
  return {
    v: 1, k, t: "probe", tier: r.report?.tier ?? "not-read", resource: r.resourceUrl.slice(0, 200), payTo: r.requirement.payTo,
    amount: r.requirement.amount ?? "0", ...(r.requirement.asset === HBAR ? { asset: HBAR } : {}), ...(r.for ? { for: r.for } : {}), p: r.checks ?? { P1: "not-read", P2: "not-read", P3: "not-read", P4: "not-read" },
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
      const seen = await ctx.payout.incoming(r.payment.settledTx, r.payment.asset);
      if (!seen) throw new Error(`probe payment ${r.payment.settledTx} not visible yet`);
      r.payment.payer = seen.payer;
      r.payment.amountAtomic = seen.amountAtomic.toString();
      r.payment.payerConfirmed = true;
      await store.save(r);
    }
    const line: LedgerEntry = {
      v: 1, k: `probe:${r.id}:revenue`, t: "revenue", tag: paymentTag(ctx, r.payment.payer!), item: "probe",
      ...(await valueOf(ctx, r.payment.asset ?? ctx.usdcTokenId, BigInt(r.payment.amountAtomic!))),
      ref: r.payment.settledTx, from: r.payment.payer,
    };
    await submitOnce(ctx.hcs, ctx.topics.ledger, line, r.hcs[line.k], save(line.k));
    r.revenueDone = true;
    await store.save(r);
  }
  if (!r.costDone && r.purchase?.tx) {
    const line = await purchaseLine(ctx, r, "purchase", r.purchase.tx);
    await submitOnce(ctx.hcs, ctx.topics.ledger, line, r.hcs[line.k], save(line.k));
    r.costDone = true;
    await store.save(r);
  }
  // The retry charged a second time (P3 fail): that payment is a cost too.
  if (r.purchase?.retryTx && !r.hcs[`probe:${r.id}:retry`]?.sequence) {
    const line = await purchaseLine(ctx, r, "retry", r.purchase.retryTx);
    await submitOnce(ctx.hcs, ctx.topics.ledger, line, r.hcs[line.k], save(line.k));
  }
}

/** Cost line of one purchase from the seller: USDC at face value, HBAR at the current rate. */
async function purchaseLine(ctx: MinterContext, r: ProbeRecord, what: "purchase" | "retry", tx: string): Promise<LedgerEntry> {
  const atomic = BigInt(r.requirement.amount ?? 0);
  // Buying from paidcheck's own test seller is test traffic, not a real input cost.
  const tag = ctx.fixturePayers.has(r.requirement.payTo) ? ("fixture" as const) : ("operational" as const);
  const item = `${r.for === "board" ? "board" : "probe"}.${what}`;
  const base = { v: 1 as const, k: `probe:${r.id}:${what}`, t: "cost" as const, tag, item, ref: tx, from: r.requirement.payTo };
  if (r.requirement.asset === HBAR) {
    const px = (await currentPrices(ctx)).hbar;
    return { ...base, amt: formatUnits(atomic, 8), unit: "HBAR", usd: toUsd(atomic, 8, px.usd), px };
  }
  const amount = formatUnits(atomic, 6);
  return { ...base, amt: amount, unit: "USDC", usd: amount };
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
  targets: Map<string, ProbeTarget>;
  /** "closing" refuses new probes before any 402: a probe buys before it is paid back. */
  mode?: () => string;
}) {
  /** Before payment: read the seller's 402, so the price is known and bad targets cost nothing. */
  const target: MiddlewareHandler = async (c, next) => {
    if (opts.mode?.() === "closing") return c.json({ error: "paused: paidcheck's balances are below its closing line (see /public/state economy)" }, 503);
    const url = await probeUrlOf(c);
    if (!url || !/^https:\/\//.test(url)) return c.json({ error: "give ?url=<https x402 resource>" }, 400);
    const hit = opts.targets.get(url);
    c.set("probeUrl" as never, url as never);
    if (!hit || Date.now() - hit.at > 120_000) {
      try {
        opts.targets.set(url, { at: Date.now(), ...(await probeTarget(url, ctx.usdcTokenId, () => hbarRate(ctx))) });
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
    const sig = c.req.header("payment-signature") ?? c.req.header("x-payment");
    r.payment.asset = (sig ? decodePaymentSignatureHeader(sig).accepted.asset : undefined) ?? ctx.usdcTokenId;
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
