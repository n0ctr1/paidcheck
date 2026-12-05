/**
 * GET /public/state: everything the public page shows, read live (free, cached).
 *
 * - agents: every finished /mint (name, ERC-8004 id, seller account, verdict on HCS)
 * - demo: the two fixture services' own 402 answers, checked with the same readers as /check
 *   (no HCS write, no payment: this is the page's demo, not a paid check)
 * - book: the ledger topic read back from the mirror node, summed by type and tag
 *
 * Nothing here is configured by hand: names, ids, accounts and amounts come from the job
 * store, the fixtures' live 402 answers, the chain and HCS.
 */
import type { Hono } from "hono";
import type { Economy } from "./economy.js";
import { cors } from "hono/cors";
import type { HcsMessage, LedgerEntry } from "@paidcheck/ledger";
import { errorMessage, type MinterContext } from "@paidcheck/minter";
import type { Watch } from "./watch.js";
import { checkRequirement, parsePaymentRequired, type CheckContext, type CheckReport } from "@paidcheck/readers";

export const PUBLIC_ORIGINS = (process.env.PUBLIC_ORIGINS ?? "https://paidcheck.dev,http://localhost:8090")
  .split(",").map((s) => s.trim()).filter(Boolean);

/** Memoizes an async read for ttlMs; concurrent callers share one in-flight read. */
export function cached<T>(ttlMs: number, read: () => Promise<T>) {
  let at = 0;
  let value: T | undefined;
  let inflight: Promise<T> | null = null;
  return async (): Promise<T> => {
    if (value !== undefined && Date.now() - at < ttlMs) return value;
    inflight ??= read().then((v) => { value = v; at = Date.now(); return v; }).finally(() => { inflight = null; });
    return inflight;
  };
}

export interface BookLine { seq: string; at: string; t: string; tag: string; item: string; amt: string; unit: string; usd: string; ref?: string; from?: string }

export interface Book {
  topic: string;
  /** USD sums; revenue and refunds split by tag so fixture traffic is never counted as revenue. */
  usd: { revenueReal: string; revenueFixture: string; refundsReal: string; refundsFixture: string; costs: string; seed: string; funding: string; netReal: string };
  /**
   * The same costs, split by what they paid for (costGroup). Nothing is left out: the four
   * groups add up to usd.costs, and netReal stays the headline figure.
   */
  costsBy: Record<CostGroup, string>;
  /** revenueReal - refundsReal - costsBy.serving: what the paid calls earned over what serving them cost. */
  perSale: string;
  counts: Record<string, number>;
  lines: BookLine[];
  /** The latest revenue lines tagged real (newest first), so cost lines never push them off the page. */
  realLines: BookLine[];
}

export type CostGroup = "serving" | "inputs" | "setup" | "demo";

/**
 * serving: costs of answering paid calls (HCS fees for verdicts and ledger lines, gas of mints
 * a real customer paid for); inputs: purchases from other sellers (board, probes); setup:
 * paidcheck's own identity and the accounts of its fixtures; demo: gas of mints that no
 * outside customer paid for (paidcheck's fixtures and test runs).
 */
export function costGroup(l: { k: string; item: string; job?: string }, realJobs: Set<string>): CostGroup {
  if (l.job) return realJobs.has(l.job) ? "serving" : "demo";
  if (l.k.startsWith("self:") || l.k.startsWith("fixture-account:")) return "setup";
  if (/^(board|probe)\./.test(l.item)) return "inputs";
  return "serving";
}

const add = (a: number, s: string) => a + (Number(s) || 0);
const usd = (n: number) => n.toFixed(6);

/** Reads every ledger line of the topic (oldest first) and sums it. */
export async function readBook(mirrorUrl: string, topic: string, keep = 40): Promise<Book> {
  const base = mirrorUrl.replace(/\/$/, "");
  const lines: BookLine[] = [];
  const costs: { k: string; item: string; job?: string; usd: string }[] = [];
  const realJobs = new Set<string>();
  const seen = new Set<string>();
  let url: string | null = `${base}/api/v1/topics/${topic}/messages?order=asc&limit=100`;
  for (let page = 0; url && page < 50; page++) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`mirror topic ${topic}: HTTP ${res.status}`);
    const d = (await res.json()) as { messages: { sequence_number: number; consensus_timestamp: string; message: string }[]; links: { next: string | null } };
    for (const m of d.messages) {
      let e: HcsMessage;
      try { e = JSON.parse(Buffer.from(m.message, "base64").toString("utf8")); } catch { continue; }
      if (!("tag" in e)) continue;
      const l = e as LedgerEntry;
      // Every line carries an idempotency key; a key seen twice is one line written twice
      // (an HCS message cannot be deleted), so only the first copy counts.
      if (seen.has(l.k)) continue;
      seen.add(l.k);
      if (l.t === "cost") costs.push({ k: l.k, item: l.item, job: l.job, usd: l.usd });
      if (l.t === "revenue" && l.tag === "real" && l.job) realJobs.add(l.job);
      lines.push({
        seq: String(m.sequence_number), at: new Date(Number(m.consensus_timestamp.split(".")[0]) * 1000).toISOString(),
        t: l.t, tag: l.tag, item: l.item, amt: l.amt, unit: l.unit, usd: l.usd, ref: l.ref, from: l.from,
      });
    }
    url = d.links.next ? `${base}${d.links.next}` : null;
  }
  const s = { revenueReal: 0, revenueFixture: 0, refundsReal: 0, refundsFixture: 0, costs: 0, seed: 0, funding: 0 };
  const counts: Record<string, number> = {};
  for (const l of lines) {
    counts[`${l.t}:${l.tag}`] = (counts[`${l.t}:${l.tag}`] ?? 0) + 1;
    if (l.t === "revenue") l.tag === "real" ? (s.revenueReal = add(s.revenueReal, l.usd)) : (s.revenueFixture = add(s.revenueFixture, l.usd));
    else if (l.t === "refund") l.tag === "real" ? (s.refundsReal = add(s.refundsReal, l.usd)) : (s.refundsFixture = add(s.refundsFixture, l.usd));
    else if (l.t === "cost") s.costs = add(s.costs, l.usd);
    else if (l.t === "seed") s.seed = add(s.seed, l.usd);
    else if (l.t === "funding") s.funding = add(s.funding, l.usd);
  }
  const by: Record<CostGroup, number> = { serving: 0, inputs: 0, setup: 0, demo: 0 };
  for (const c of costs) by[costGroup(c, realJobs)] = add(by[costGroup(c, realJobs)], c.usd);
  return {
    topic,
    costsBy: { serving: usd(by.serving), inputs: usd(by.inputs), setup: usd(by.setup), demo: usd(by.demo) },
    perSale: usd(s.revenueReal - s.refundsReal - by.serving),
    usd: {
      revenueReal: usd(s.revenueReal), revenueFixture: usd(s.revenueFixture), refundsReal: usd(s.refundsReal), refundsFixture: usd(s.refundsFixture),
      costs: usd(s.costs), seed: usd(s.seed), funding: usd(s.funding), netReal: usd(s.revenueReal - s.refundsReal - s.costs),
    },
    counts,
    lines: lines.slice(-keep).reverse(),
    realLines: lines.filter((l) => l.t === "revenue" && l.tag === "real").slice(-keep).reverse(),
  };
}

export interface DemoCase { path: string; url: string; requirement: unknown; report: CheckReport | null; error?: string }

export function mountPublic(app: Hono, ctx: MinterContext, opts: {
  checkPriceUsd: string;
  getCheckCtx: () => CheckContext;
  watch?: Watch;
  publicBaseUrl: string;
  self?: { agentId: string; name: string };
  fixturePaths?: { honest: string; impostor: string };
  economy?: Economy;
}) {
  app.use("/public/*", cors({ origin: PUBLIC_ORIGINS, allowMethods: ["GET"] }));

  const agents = cached(30_000, async () => {
    const jobs = (await ctx.store.list()).filter((j) => j.status === "done" && j.agentId);
    const watched = new Map((await opts.watch?.all() ?? []).map((w) => [w.jobId, w.watch]));
    return jobs
      .map((j) => ({
        watch: watched.get(j.id) ? {
          state: watched.get(j.id)!.state, status: watched.get(j.id)!.status ?? "active", badSince: watched.get(j.id)!.badSince ?? null,
          last: watched.get(j.id)!.last ?? null, history: watched.get(j.id)!.history.slice(-5),
        } : null,
        name: j.name, agentId: j.agentId!, seller: j.input.seller.accountId, endpoint: j.input.endpoint,
        verdict: j.verdict ? `${j.verdict.topicId}/${j.verdict.sequence}` : null,
        mintTx: j.payment?.settledTx ?? j.payment?.txId ?? null,
        paidUsd: j.quote?.usd ?? null, at: j.payment?.at ?? null,
        fixture: ctx.fixturePayers.has(j.payment?.payer ?? ""),
      }))
      .sort((a, b) => Number(b.agentId) - Number(a.agentId));
  });

  /** Asks our own fixture route for its 402 (in-process), then checks it like /check does. */
  const demoCase = async (path: string): Promise<DemoCase> => {
    const url = `${opts.publicBaseUrl}${path}`;
    try {
      const res = await app.request(path);
      const header = res.headers.get("payment-required");
      if (res.status !== 402 || !header) throw new Error(`fixture answered ${res.status}`);
      const pr = parsePaymentRequired(JSON.parse(Buffer.from(header, "base64").toString("utf8")));
      const requirement = pr.accepts[0]!;
      return { path, url: pr.resourceUrl, requirement, report: await checkRequirement(opts.getCheckCtx(), requirement, pr.resourceUrl) };
    } catch (e) {
      return { path, url, requirement: null, report: null, error: errorMessage(e) };
    }
  };
  const demo = cached(120_000, async () => {
    if (!opts.fixturePaths) return null;
    const [honest, impostor] = await Promise.all([demoCase(opts.fixturePaths.honest), demoCase(opts.fixturePaths.impostor)]);
    return { honest, impostor, checkedAt: new Date().toISOString() };
  });

  const book = cached(60_000, () => readBook(ctx.mirrorUrl, ctx.topics.ledger));

  app.get("/public/state", async (c) => {
    const settle = async <T>(p: Promise<T>) => p.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, error: errorMessage(e) }));
    const [a, d, b] = await Promise.all([settle(agents()), settle(demo()), settle(book())]);
    c.header("cache-control", "public, max-age=30");
    return c.json({
      network: "hedera:testnet",
      api: opts.publicBaseUrl,
      operator: ctx.operatorAccountId,
      parent: ctx.parentName,
      self: opts.self ?? null,
      topics: ctx.topics,
      usdc: ctx.usdcTokenId,
      prices: { checkUsd: opts.checkPriceUsd, mintMarginUsd: ctx.marginUsd },
      economy: opts.economy?.view() ?? null,
      agents: a.ok ? a.v : { error: a.error },
      demo: d.ok ? d.v : { error: d.error },
      book: b.ok ? b.v : { error: b.error },
      at: new Date().toISOString(),
    });
  });
}
