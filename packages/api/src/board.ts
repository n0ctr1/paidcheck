/**
 * The payee board: live x402 sellers that take payment on Hedera, each checked with the same
 * readers as /check (I1-I5 and the Hedera profile), free and public at GET /public/board.
 *
 * It answers the question the ERC-8478 authors measured (5 of 5,591 x402 agents had a payTo
 * matching their agent wallet) for Hedera: of the sellers live right now, whose payTo can a
 * buyer tie to a public identity? It also reads whether each payee account could be bound at
 * all (an ECDSA account with an EVM alias can sign an ERC-8478 delegation; see bindkit).
 *
 * The scan only reads (402 answers, mirror nodes, registries, ENS): it spends nothing and
 * writes nothing to HCS. Results are facts about public 402 answers, not ratings: "unbound"
 * means no public identity vouches for the payee, not that the seller is dishonest.
 *
 * Sellers are the ones announced in the ETHGlobal Agentic Markets Hedera channel, plus any
 * endpoint submitted at POST /board (it must answer 402 with a Hedera entry).
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Hono } from "hono";
import type { PaymentRequirement } from "@paidcheck/binding";
import {
  HEDERA_MAINNET_MIRROR, X402ParseError, assertPublicHttps, checkRequirement, parsePaymentRequired, readHederaAccount,
  type CheckContext,
} from "@paidcheck/readers";
import { errorMessage } from "@paidcheck/minter";
import { RateLimiter, clientIp, rateLimit } from "./ratelimit.js";
import type { ProbeStore } from "./probe.js";

export interface BoardTarget {
  url: string;
  method: "GET" | "POST";
  /** JSON body for POST resources (sent as is). */
  body?: string;
  /** Where the seller announced it, or "submitted". */
  source: string;
  addedAt: string;
}

export interface BoardEntry {
  network: string;
  asset: string;
  amount: string | null;
  payTo: string;
  tier: string;
  outcomes: Record<string, string>;
  ens: string | null;
  /** The payee is an ECDSA account with an EVM alias: it could sign an ERC-8478 delegation. null = not read. */
  bindable: boolean | null;
  /** extra.idempotency.supported in the 402 answer (retry without a second charge). */
  idempotency: boolean;
}

export interface BoardResult {
  url: string;
  host: string;
  method: string;
  source: string;
  checkedAt: string;
  error?: string;
  entries: BoardEntry[];
}

const ANNOUNCED = "announced in the ETHGlobal Agentic Markets Hedera channel";
const SEED: Omit<BoardTarget, "addedAt">[] = [
  // paidcheck itself, as a control row: it carries its identity in its 402 and should read bound.
  { url: "https://api.paidcheck.dev/check", method: "POST", source: "paidcheck itself", body: JSON.stringify({ url: "https://api.paidcheck.dev/fixtures/weather" }) },
  { url: "https://spread-agent.vercel.app/signal/divergence", method: "GET", source: ANNOUNCED },
  { url: "https://spread-agent.vercel.app/signal/regime", method: "GET", source: ANNOUNCED },
  { url: "https://listreceipt-b63st.sprites.app/report/application", method: "GET", source: ANNOUNCED },
  { url: "https://134.209.89.233.sslip.io/report?pool=0x37814edc1ae88cf27c0c346648721fb04e7e0ae7", method: "GET", source: ANNOUNCED },
  { url: "https://shopper-service-xi.vercel.app/test?url=https://api.paidcheck.dev/fixtures/weather", method: "GET", source: ANNOUNCED },
  { url: "https://fallow-hedera.vercel.app/api/v1/scan/0.0.8428337", method: "GET", source: ANNOUNCED },
  {
    url: "https://api.rhizo.reza.dev/v1/chat/completions", method: "POST", source: ANNOUNCED,
    body: JSON.stringify({ model: "nvidia/nemotron-3-super-120b", messages: [{ role: "user", content: "ping" }] }),
  },
];

const MAX_TARGETS = 200;
/** How long a seller may take to answer with its 402 (some free tiers wake up slowly). */
const TIMEOUT_MS = Number(process.env.BOARD_FETCH_TIMEOUT_SECONDS ?? 10) * 1000;

/** The 402 answer of a target: GET or POST, at most two redirects, each hop public https. */
export async function fetchTarget402(t: Pick<BoardTarget, "url" | "method" | "body">) {
  let url = t.url;
  for (let hop = 0; hop < 3; hop++) {
    await assertPublicHttps(url);
    const res = await fetch(url, {
      method: t.method, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(t.method === "POST" ? { body: t.body ?? "{}", headers: { "content-type": "application/json" } } : {}),
    });
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get("location")) {
      url = new URL(res.headers.get("location")!, url).href;
      continue;
    }
    if (res.status !== 402) throw new X402ParseError(`answered ${res.status}, not 402`);
    const header = res.headers.get("payment-required");
    const raw = header ? JSON.parse(Buffer.from(header, "base64").toString("utf8")) : JSON.parse((await res.text()).slice(0, 64_000));
    return parsePaymentRequired(raw, url);
  }
  throw new X402ParseError("too many redirects");
}

export async function scanTarget(cctx: CheckContext, t: BoardTarget): Promise<BoardResult> {
  const base = { url: t.url, host: new URL(t.url).host, method: t.method, source: t.source, checkedAt: new Date().toISOString() };
  try {
    const pr = await fetchTarget402(t);
    const hedera = pr.accepts.filter((a) => a.network.startsWith("hedera:"));
    if (!hedera.length) return { ...base, error: "no Hedera entry in the 402 answer", entries: [] };
    const entries: BoardEntry[] = [];
    for (const req of hedera) {
      const r = await checkRequirement(cctx, req as PaymentRequirement, pr.resourceUrl);
      const mirror = req.network === "hedera:mainnet" ? (cctx.hederaMainnetMirrorUrl ?? HEDERA_MAINNET_MIRROR) : cctx.hederaMirrorUrl;
      const acct = await readHederaAccount(mirror, req.payTo).catch(() => undefined);
      const extra = (req as { extra?: { idempotency?: { supported?: boolean } } }).extra;
      entries.push({
        network: req.network, asset: req.asset, amount: req.amount ?? null, payTo: req.payTo,
        tier: r.tier, outcomes: r.outcomes as Record<string, string>, ens: r.identity.ens,
        bindable: acct === undefined ? null : !!acct && !!acct.evmAddress && acct.keyAddress?.toLowerCase() === acct.evmAddress.toLowerCase(),
        idempotency: extra?.idempotency?.supported === true,
      });
    }
    return { ...base, entries };
  } catch (e) {
    return { ...base, error: errorMessage(e).slice(0, 200), entries: [] };
  }
}

interface BoardFile { targets: BoardTarget[]; results: Record<string, BoardResult> }

export class BoardStore {
  constructor(readonly file: string) {}
  async load(): Promise<BoardFile> {
    const f = await readFile(this.file, "utf8").then((s) => JSON.parse(s) as BoardFile).catch((): BoardFile => ({ targets: [], results: {} }));
    const now = new Date().toISOString();
    for (const s of SEED) if (!f.targets.some((t) => t.url === s.url)) f.targets.push({ ...s, addedAt: now });
    return f;
  }
  async save(f: BoardFile) {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(`${this.file}.tmp`, JSON.stringify(f, null, 2));
    await rename(`${this.file}.tmp`, this.file);
  }
}

/** Board summary for the page: counts by tier, how many payees could be bound. */
export function boardSummary(results: BoardResult[]) {
  const entries = results.flatMap((r) => r.entries);
  const by = (t: string) => entries.filter((e) => e.tier === t).length;
  return {
    services: results.length, read: results.filter((r) => !r.error).length, payees: entries.length,
    bound: by("bound"), unbound: by("unbound"), mismatch: by("mismatch"), notRead: by("not-read"),
    bindable: entries.filter((e) => e.bindable).length, idempotent: results.filter((r) => r.entries.some((e) => e.idempotency)).length,
  };
}

export function mountBoard(app: Hono, getCheckCtx: () => CheckContext, o: { file: string; scan: boolean; everyMs?: number | (() => number); probes?: ProbeStore }) {
  const store = new BoardStore(o.file);
  let running: Promise<void> | null = null;
  let lock: Promise<unknown> = Promise.resolve();
  const locked = <T>(f: () => Promise<T>) => (lock = lock.then(f, f)) as Promise<T>;

  const scanAll = () => (running ??= (async () => {
    const { targets } = await store.load();
    for (const t of targets) {
      const r = await scanTarget(getCheckCtx(), t);
      await locked(async () => {
        const f = await store.load();
        f.results[t.url] = r;
        await store.save(f);
      });
    }
  })().catch((e) => console.error(`board: ${errorMessage(e)}`)).finally(() => { running = null; }));

  if (o.scan) {
    setTimeout(() => void scanAll(), 20_000).unref?.();
    // The interval is read again before each scan: the economy slows it down in saving mode.
    const every = () => (typeof o.everyMs === "function" ? o.everyMs() : o.everyMs ?? 30 * 60_000);
    const next = () => setTimeout(() => { void scanAll(); next(); }, every()).unref?.();
    next();
  }

  app.get("/public/board", async (c) => {
    const f = await store.load();
    const results = f.targets.map((t) => f.results[t.url]).filter((r): r is BoardResult => !!r)
      .sort((a, b) => Number(!!a.error) - Number(!!b.error) || a.host.localeCompare(b.host));
    // paidcheck's own purchases for the board (scripts/board-probe.ts): P1-P4 after payment.
    const bought = (await o.probes?.all().catch(() => []) ?? []).filter((p) => p.for === "board" && p.checks)
      .sort((a, b) => a.at.localeCompare(b.at));
    const latest = new Map(bought.map((p) => [p.url ?? p.resourceUrl, p]));
    const withProbe = results.map((r) => {
      const p = latest.get(r.url);
      return p ? { ...r, probe: {
        at: p.at, checks: p.checks, hcsRef: p.ref ?? null, tx: p.purchase?.tx ?? null, retryTx: p.purchase?.retryTx ?? null,
        retryReplayed: p.purchase?.retryReplayed ?? false, ms: p.purchase?.ms ?? null, asset: p.requirement.asset, amount: p.requirement.amount ?? null,
      } } : r;
    });
    return c.json({ summary: boardSummary(results), results: withProbe, scanning: running !== null });
  });

  /** Free: add an x402 endpoint that takes payment on Hedera; it is checked at once. */
  app.post("/board", rateLimit(new RateLimiter(3), clientIp), async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as { url?: unknown; method?: unknown; body?: unknown };
    if (typeof b.url !== "string" || b.url.length > 500) return c.json({ error: "url (string) required" }, 400);
    const method = b.method === "POST" ? "POST" : "GET";
    const body = typeof b.body === "string" && b.body.length <= 4_000 ? b.body : undefined;
    let url: string;
    try { url = new URL(b.url).href; } catch { return c.json({ error: "invalid url" }, 400); }
    const target: BoardTarget = { url, method, ...(body ? { body } : {}), source: "submitted", addedAt: new Date().toISOString() };
    const r = await scanTarget(getCheckCtx(), target);
    if (r.error) return c.json({ error: `not added: ${r.error}` }, 422);
    await locked(async () => {
      const f = await store.load();
      if (!f.targets.some((t) => t.url === url)) {
        if (f.targets.length >= MAX_TARGETS) throw new Error("board full");
        f.targets.push(target);
      }
      f.results[url] = r;
      await store.save(f);
    });
    return c.json(r);
  });

  return { scanAll };
}
