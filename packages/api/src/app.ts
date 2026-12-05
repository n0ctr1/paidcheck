import { Hono, type MiddlewareHandler } from "hono";
import type { LocalAccount } from "viem";
import { Transaction } from "@hiero-ledger/sdk";
import { x402ResourceServer } from "@x402/core/server";
import { decodePaymentResponseHeader, decodePaymentSignatureHeader, type FacilitatorClient, type HTTPRequestContext, type PaymentOption } from "@x402/core/http";
import { paymentMiddleware } from "@x402/hono";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import {
  JobStore,
  MintInputError,
  PAYEE_NETWORK,
  assertMintInput,
  assertNameAvailable,
  errorMessage,
  paymentOutcome,
  payerFromSignedTransfer,
  quoteMint,
  requoteInput,
  runJob,
  validateInput,
  type MintInput,
  type MintJob,
  type MinterContext,
  HBAR_ASSET,
} from "@paidcheck/minter";
import { checkRequirement, type CheckContext } from "@paidcheck/readers";
import { ERC8004_TESTNET } from "@paidcheck/erc8004";
import { HEDERA_TESTNET_CHAIN_ID } from "@paidcheck/hedera";
import { CHECK_PRICE_ATOMIC, CheckStore, afterCheckSettled, checkContextFrom, checkHandler, writeCheckRevenue, type CheckRecord } from "./check.js";
import { mountFixtures, type FixtureConfig } from "@paidcheck/fixtures";
import type { x402Client } from "@x402/core/client";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { PAYMENT_IDENTIFIER, declarePaymentIdentifierExtension, paymentIdentifierResourceServerExtension } from "@x402/extensions/payment-identifier";
import type { PaymentRequirement } from "@paidcheck/binding";
import { ProbeStore, mountProbe, probePrice, writeProbeLines, type ProbeTarget } from "./probe.js";
import { hbarRate, tinybarFor } from "./pricing.js";
import type { Economy } from "./economy.js";
import { idempotency } from "./idempotency.js";
import { mountBoard } from "./board.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createServer as createMcpServer } from "@paidcheck/mcp";
import { mountPublic } from "./public.js";
import { FeeBook } from "./fees.js";
import { Watch } from "./watch.js";
import { formatUnits } from "@paidcheck/ledger";
import { SerialQueue } from "./queue.js";
import { RateLimiter, clientIp, rateLimit } from "./ratelimit.js";

export const NETWORK = "hedera:testnet";
export const MINT_PAYMENT_TIMEOUT_SECONDS = 120;
/** Statuses the background worker drives forward. */
const ACTIVE = new Set(["paid", "minting", "awaiting_wallet", "finalizing", "refunding"]);

export interface AppOptions {
  facilitator: FacilitatorClient;
  /** Override the job runner (tests). */
  runJobFn?: (ctx: MinterContext, job: MintJob) => Promise<MintJob>;
  /** Override the quote (tests). */
  quoteFn?: typeof quoteMint;
  /** Override pre-payment checks of the name and seller (tests). */
  checkFn?: (ctx: MinterContext, job: MintJob) => Promise<void>;
  quotesPerMinute?: number;
  /** Override the chain readers of /check (tests). */
  checkCtx?: CheckContext;
  /** Where paid checks are persisted until their revenue line is written. */
  checksDir?: string;
  /** State of the HCS fee book (data/hcs-fees.json). */
  feesFile?: string;
  /** Where watch records are kept (data/watch). */
  watchDir?: string;
  /** Demo fixtures (honest seller and impostor), when their identity exists. */
  fixtures?: FixtureConfig;
  /** x402 client paying from paidcheck's own account; enables POST /probe. */
  probeClient?: x402Client;
  probesDir?: string;
  /** Scan the payee board periodically (main: true; tests: off). */
  boardScan?: boolean;
  /** Adaptive behaviour from paidcheck's balances (economy.ts); absent in tests = normal. */
  economy?: Economy;
  boardFile?: string;
  /** Public origin of the API and paidcheck's own identity, for GET /public/state. */
  publicBaseUrl?: string;
  /** paidcheck's own agent; delegations by asset (selfDelegation.ts) go into its 402 extra. */
  self?: { agentId: string; name: string; delegations?: Record<string, unknown> };
  /** paidcheck's agent wallet: signs a PayeeAttestation for every bound report (Tachi guard). */
  attester?: LocalAccount;
}

export function publicJob(job: MintJob) {
  return {
    id: job.id,
    status: job.status,
    error: job.error,
    name: job.name,
    agentId: job.agentId,
    resolver: job.resolver,
    seller: job.input.seller,
    endpoint: job.input.endpoint,
    quote: job.quote,
    verdict: job.verdict,
    payment: job.payment && { state: job.payment.state, payer: job.payment.payer, tx: job.payment.settledTx ?? job.payment.txId },
    refund: job.refund && { state: job.refund.state, tx: job.refund.txId, amountAtomic: job.refund.amountAtomic },
    failures: job.failures,
    delegation: job.delegation?.value ?? null,
    delegationValidUntil: job.delegation?.validUntil ?? null,
    delegations: Object.fromEntries(Object.entries(job.delegations ?? {}).map(([a, k]) => [a, k.value])),
    assets: job.input.assets ?? null,
    txs: Object.fromEntries(Object.entries(job.txs).map(([k, t]) => [k, { chain: t.chain, hash: t.hash, status: t.status }])),
  };
}

export function createApp(ctx: MinterContext, opts: AppOptions) {
  const app = new Hono();
  const queue = new SerialQueue();
  const running = new Set<string>();
  const doRun = opts.runJobFn ?? runJob;
  const doQuote = opts.quoteFn ?? quoteMint;
  const preflight = opts.checkFn ?? (async (c: MinterContext, job: MintJob) => {
    await validateInput(job.input, c.parentName, c.sepolia.wallet.chain.id, c.mirrorUrl);
    await assertNameAvailable(c, job);
  });

  /** Runs a job in the background, one job at a time (one writer per wallet). */
  const kick = (id: string) => {
    if (running.has(id)) return;
    running.add(id);
    void queue
      .run(async () => {
        const job = await ctx.store.get(id);
        if (job && ACTIVE.has(job.status)) await doRun(ctx, job);
      })
      .catch((e) => console.error(`job ${id}: ${errorMessage(e)}`))
      .finally(() => running.delete(id));
  };

  const checks = new CheckStore(opts.checksDir ?? process.env.CHECKS_DIR?.trim() ?? "data/checks");
  let checkCtx: CheckContext | undefined;
  const getCheckCtx = () => (checkCtx ??= opts.checkCtx ?? checkContextFrom(ctx));
  const watch = new Watch(ctx, getCheckCtx, opts.watchDir ?? process.env.WATCH_DIR?.trim() ?? "data/watch");
  const probes = new ProbeStore(opts.probesDir ?? process.env.PROBES_DIR?.trim() ?? "data/probes");
  const probeTargets = new Map<string, ProbeTarget>();
  const jobIntents = async () => (await ctx.store.list()).flatMap((j) => Object.values(j.hcs));
  const fees = new FeeBook(opts.feesFile ?? process.env.HCS_FEES_FILE?.trim() ?? "data/hcs-fees.json", ctx, {
    messages: async () => [
      ...(await jobIntents()),
      ...(await checks.all()).flatMap((r) => Object.values(r.hcs)),
      ...(await watch.all()).flatMap((w) => Object.values(w.hcs)),
      ...(await probes.all()).flatMap((r) => Object.values(r.hcs)),
    ],
    bookedBefore: jobIntents,
  });

  /** Resume every unfinished paid job; check waiting jobs for the seller's setAgentWallet. */
  const sweep = async () => {
    for (const job of await ctx.store.list()) if (ACTIVE.has(job.status)) kick(job.id);
    for (const r of await probes.all()) {
      if ((r.payment.settledTx || r.for === "board") && (!r.revenueDone && !!r.payment.settledTx || (r.purchase?.tx && !r.costDone) || (r.purchase?.retryTx && !r.hcs[`probe:${r.id}:retry`]?.sequence))) {
        await writeProbeLines(ctx, probes, r).catch((e) => console.error(`probe ${r.id}: ${errorMessage(e)}`));
      }
    }
    for (const r of await checks.pending()) {
      if (r.payment.settledTx) await writeCheckRevenue(ctx, checks, r).catch((e) => console.error(`check ${r.id}: ${errorMessage(e)}`));
    }
    await fees.run().catch((e) => console.error(`hcs fees: ${errorMessage(e)}`));
  };

  const ipLimit = new RateLimiter(opts.quotesPerMinute ?? 10);
  const sellerLimit = new RateLimiter(Math.max(1, Math.floor((opts.quotesPerMinute ?? 10) / 2)));

  app.get("/health", (c) => c.json({ ok: true, network: NETWORK }));

  /**
   * Free quote. Validates the seller's signature and inputs and prices the mint; writes
   * nothing on chain. Rate-limited per IP and per seller account.
   */
  app.post(
    "/mint/prepare",
    rateLimit(ipLimit, clientIp),
    rateLimit(sellerLimit, async (c) => String(((await c.req.json().catch(() => ({}))) as MintInput).seller?.accountId)),
    async (c) => {
      if (opts.economy?.state.mode === "closing") {
        return c.json({ error: "paused: paidcheck's balances are below its closing line, too low to finish a mint safely (see /public/state economy)" }, 503);
      }
      const input = (await c.req.json().catch(() => null)) as MintInput;
      try {
        assertMintInput(input);
      } catch (e) {
        return c.json({ error: errorMessage(e) }, 400);
      }
      const name = `${input.label}.${ctx.parentName}`;
      let job = await ctx.store.create(name, input);
      try {
        if (JobStore.isLegacy(job) || job.status === "quoted") {
          // Unpaid jobs of the old flow are finished through this one: their mined steps are
          // priced from their receipts and reused by the mint job.
          const kept = requoteInput(job.input, input, Object.keys(job.txs).length > 0);
          job = { ...job, status: "quoted", input: kept, error: undefined };
          await preflight(ctx, job);
          job.quote = await doQuote(ctx, job);
          await ctx.store.save(job);
        }
      } catch (e) {
        if (e instanceof MintInputError) return c.json({ error: e.message }, 400);
        throw e;
      }
      return c.json(publicJob(job), 200);
    },
  );

  app.get("/mint/:id", async (c) => {
    const job = await ctx.store.get(c.req.param("id"));
    return job ? c.json(publicJob(job)) : c.json({ error: "not found" }, 404);
  });

  /** Free: ask the worker to look at a job now (e.g. right after the seller's setAgentWallet). */
  app.post("/mint/:id/resume", async (c) => {
    const job = await ctx.store.get(c.req.param("id"));
    if (!job) return c.json({ error: "not found" }, 404);
    kick(job.id);
    return c.json(publicJob(job), 202);
  });

  // --- paid: guard -> bookkeeping -> x402 (verify, handler, settle) ---

  const settled = async (job: MintJob) => {
    job.payment!.state = "settled";
    job.status = "paid";
    await ctx.store.save(job);
    kick(job.id);
  };

  /**
   * Before any 402: reconcile an earlier payment (so a retry is never charged twice), then
   * require a live quote and a name that is still available.
   */
  const guard: MiddlewareHandler = async (c, next) => {
    const job = await ctx.store.get(c.req.param("id") ?? "");
    if (!job) return c.json({ error: "not found" }, 404);
    if (job.payment?.state === "settling") {
      const outcome = await paymentOutcome(ctx, job.payment.txId);
      if (outcome === "settled") {
        await settled(job);
        return c.json({ error: "already paid", job: publicJob(job) }, 409);
      }
      if (outcome === "unknown") return c.json({ error: "an earlier payment is still settling, retry later", job: publicJob(job) }, 409);
      job.payment.state = "failed";
      await ctx.store.save(job);
    }
    if (job.status !== "quoted" || !job.quote) return c.json({ error: `job is ${job.status}`, job: publicJob(job) }, 409);
    if (Date.parse(job.quote.expiresAt) < Date.now()) return c.json({ error: "quote expired, request a new one", job: publicJob(job) }, 409);
    try {
      await preflight(ctx, job);
    } catch (e) {
      return c.json({ error: errorMessage(e) }, e instanceof MintInputError ? 409 : 503);
    }
    await next();
  };

  /** After x402 settled (or not): mark paid and start the mint job. */
  const bookkeeping: MiddlewareHandler = async (c, next) => {
    await next();
    const job = await ctx.store.get(c.req.param("id") ?? "");
    if (!job?.payment || job.payment.state !== "settling") return;
    const header = c.res.headers.get("PAYMENT-RESPONSE") ?? c.res.headers.get("X-PAYMENT-RESPONSE");
    const settle = header ? decodePaymentResponseHeader(header) : null;
    if (c.res.status < 300 && settle?.success) {
      job.payment.settledTx = settle.transaction;
      await settled(job);
      c.res = new Response(JSON.stringify(publicJob(job)), { status: 200, headers: c.res.headers });
    } else if (settle && !settle.success) {
      job.payment.state = "failed";
      await ctx.store.save(job);
    }
    // No settle response at all: unknown; the guard reconciles on the next attempt.
  };

  const server = new x402ResourceServer(opts.facilitator).register(NETWORK, new ExactHederaScheme())
    .registerExtension(bazaarResourceServerExtension)
    .registerExtension(paymentIdentifierResourceServerExtension);
  // payment-identifier, optional: a client may put an id in its payment and retry with it
  // without a second charge (idempotency.ts keys on it as well as on Idempotency-Key).
  const paymentIdentifier = { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(false) };
  // x402 Bazaar: the facilitator (Blocky402) lists routes that declare the discovery extension
  // once a paying client echoes it. The resource URL is given explicitly: behind the TLS proxy
  // the app itself sees http, and catalogs drop non-https or relative resource URLs.
  const base = (opts.publicBaseUrl ?? "https://api.paidcheck.dev").replace(/\/$/, "");
  const reportExample = {
    tier: "bound", payTo: "0.0.11721904", network: "hedera:testnet",
    outcomes: { erc8478: "verified-delegation", hedera: "verified-alias", ens: "ens-verified" },
    identity: { ens: "weather.paidcheck.eth", registry: "eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e", agentId: "233" },
    hcsRef: "0.0.11722273/9",
  };
  // paidcheck's own identity in its 402 answers (ERC-8478 section 1: extra.erc8004), so a buyer
  // can check paidcheck itself: agent wallet = the EVM alias of payTo (Hedera profile).
  const ownExtra = (asset: string) => ({
    ...(opts.self ? { erc8004: {
      registry: `eip155:${HEDERA_TESTNET_CHAIN_ID}:${ERC8004_TESTNET.identityRegistry}`, agentId: opts.self.agentId,
      ...(opts.self.delegations?.[asset] ? { delegation: opts.self.delegations[asset] } : {}),
    } } : {}),
    idempotency: { supported: true, header: "Idempotency-Key" },
  });
  /** One price in micro-USD, offered in USDC and in HBAR (pricing.ts). */
  const both = (o: { maxTimeoutSeconds: number; usdAtomic: (rc: HTTPRequestContext) => Promise<bigint> }): PaymentOption[] => [
    {
      scheme: "exact", network: NETWORK, payTo: ctx.operatorAccountId, maxTimeoutSeconds: o.maxTimeoutSeconds, extra: ownExtra(ctx.usdcTokenId),
      price: async (rc: HTTPRequestContext) => ({ amount: (await o.usdAtomic(rc)).toString(), asset: ctx.usdcTokenId }),
    },
    {
      scheme: "exact", network: NETWORK, payTo: ctx.operatorAccountId, maxTimeoutSeconds: o.maxTimeoutSeconds, extra: ownExtra(HBAR_ASSET),
      price: async (rc: HTTPRequestContext) => ({ amount: tinybarFor(await o.usdAtomic(rc), await hbarRate(ctx)).toString(), asset: HBAR_ASSET }),
    },
  ];
  const paid = paymentMiddleware(
    {
      "POST /mint/:id/pay": {
        accepts: {
          scheme: "exact",
          network: NETWORK,
          payTo: ctx.operatorAccountId,
          maxTimeoutSeconds: MINT_PAYMENT_TIMEOUT_SECONDS,
          price: async (rc) => {
            const job = await ctx.store.get(rc.path.split("/")[2] ?? "");
            if (!job?.quote) throw new Error("no quote for job");
            return { amount: job.quote.usdcAtomic, asset: ctx.usdcTokenId };
          },
        },
        description: "paidcheck /mint: bind an agent's payee to its ENS name",
        mimeType: "application/json",
      },
      "POST /check": {
        // USDC first (existing clients pick the first entry they can pay), then the same price
        // in HBAR at the network exchange rate: most x402 agents on Hedera testnet hold HBAR.
        accepts: both({ maxTimeoutSeconds: 60, usdAtomic: async () => CHECK_PRICE_ATOMIC }),
        resource: `${base}/check`,
        description: "paidcheck /check: is this x402 payTo the agent's? ERC-8478 + ENS + Hedera profile",
        mimeType: "application/json",
        serviceName: "paidcheck check",
        tags: ["x402", "payee-check", "erc-8004", "ens", "hedera"],
        iconUrl: "https://paidcheck.dev/apple-touch-icon.png",
        extensions: { ...paymentIdentifier, ...declareDiscoveryExtension({
          bodyType: "json",
          input: { url: "https://api.paidcheck.dev/fixtures/weather" },
          inputSchema: {
            properties: {
              url: { type: "string", description: "x402 resource; paidcheck reads its 402 answer" },
              requirement: { type: "object", description: "one accepts entry of a 402 answer (with resourceUrl)" },
              resourceUrl: { type: "string" },
            },
          },
          output: { example: { reports: [reportExample], payment: "0.0.7162784@1796423803.405461348" } },
        }) },
      },
      "POST /probe": {
        accepts: both({
          maxTimeoutSeconds: 120,
          usdAtomic: async (rc) => {
            const fromBody = (await rc.adapter.getBody?.()) as { url?: unknown } | undefined;
            const url = rc.adapter.getQueryParam?.("url") ?? fromBody?.url;
            const t = typeof url === "string" ? probeTargets.get(url) : undefined;
            if (!t) throw new Error("no probe target");
            return probePrice(t.usdAtomic);
          },
        }),
        resource: `${base}/probe`,
        description: "paidcheck /probe: buy once from the seller and check P1-P4 (exact debit, 2xx, no double charge, paid to the bound payTo)",
        mimeType: "application/json",
        serviceName: "paidcheck probe",
        tags: ["x402", "payee-check", "probe", "hedera"],
        iconUrl: "https://paidcheck.dev/apple-touch-icon.png",
        extensions: { ...paymentIdentifier, ...declareDiscoveryExtension({
          bodyType: "json",
          input: { url: "https://api.paidcheck.dev/fixtures/weather" },
          inputSchema: { properties: { url: { type: "string", description: "x402 resource to buy from (also accepted as ?url=)" } } },
          output: { example: { probe: { ...reportExample, checks: { P1: "pass", P2: "pass", P3: "pass", P4: "pass" }, hcsRef: "0.0.11722273/14" } } },
        }) },
      },
    },
    server,
  );

  app.use("/mint/:id/pay", guard, bookkeeping, paid);

  /** After x402 settled: verdicts to HCS, hcsRef added to each report, revenue queued. */
  const checkBookkeeping: MiddlewareHandler = async (c, next) => {
    await next();
    const record = c.get("checkRecord" as never) as CheckRecord | undefined;
    const header = c.res.headers.get("PAYMENT-RESPONSE") ?? c.res.headers.get("X-PAYMENT-RESPONSE");
    const settle = header ? decodePaymentResponseHeader(header) : null;
    if (!record || c.res.status >= 300 || !settle?.success) return;
    const refs = await afterCheckSettled(ctx, checks, record, settle.transaction).catch((e) => {
      console.error(`check ${record.id}: ${errorMessage(e)}`);
      return [] as string[];
    });
    const reports = record.reports.map((r, i) => ({ ...r, hcsRef: refs[i] ?? null }));
    c.res = new Response(JSON.stringify({ reports, payment: settle.transaction }), { status: 200, headers: c.res.headers });
  };
  // Idempotency-Key before the payment step on every paid route that returns a result: a
  // retry with the same key gets the first answer and no second 402 (see idempotency.ts).
  const idem = idempotency();
  app.use("/check", idem, checkBookkeeping, paid);
  app.use("/probe", idem);
  app.use("/fixtures/*", idem);
  if (opts.probeClient) mountProbe(app, ctx, { paid, getCheckCtx, client: opts.probeClient, store: probes, targets: probeTargets, mode: () => opts.economy?.state.mode ?? "normal" });
  if (opts.fixtures) mountFixtures(app, server, opts.fixtures);
  app.post("/check", checkHandler(ctx, getCheckCtx, opts.attester));

  /** Free: the finished mint of a name (for sellers renewing their delegation). */
  /**
   * Remote MCP over Streamable HTTP, stateless (a server and transport per request, as the
   * MCP SDK advises without sessions). Free tools only; it reads this app in-process.
   */
  app.all("/mcp", async (c) => {
    const server = createMcpServer({
      remote: true, api: "http://in-process",
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => app.request(new URL(String(input)).pathname, init)) as typeof fetch,
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      void server.close();
    }
  });

  app.get("/agents/:name", async (c) => {
    const job = (await ctx.store.list()).find((j) => j.name === c.req.param("name") && j.status === "done");
    return job ? c.json(publicJob(job)) : c.json({ error: "no finished mint of that name" }, 404);
  });

  /**
   * Free: keep the seller's ERC-8478 payee delegation for a finished mint. It is accepted only
   * if the strict ERC-8478 check of the seller's own payee, with this delegation, reads
   * verified-delegation at the latest block: the same check every buyer's /check makes.
   */
  app.post("/mint/:id/delegation", rateLimit(ipLimit, clientIp), async (c) => {
    const job = await ctx.store.get(c.req.param("id"));
    if (!job) return c.json({ error: "not found" }, 404);
    if (job.status !== "done" || !job.agentId) return c.json({ error: `job is ${job.status}` }, 409);
    const body = (await c.req.json().catch(() => null)) as { delegation?: { message?: unknown; signature?: unknown } } | null;
    const d = body?.delegation;
    if (!d || typeof d.message !== "object" || !d.message || typeof d.signature !== "string") return c.json({ error: "body must be { delegation: { message, signature } }" }, 400);
    // The delegation binds one asset (ERC-8478); it must be one the seller declared at mint.
    const asset = String((d.message as { asset?: unknown }).asset ?? "");
    const assets = job.input.assets ?? [ctx.usdcTokenId];
    if (!assets.includes(asset)) return c.json({ error: `delegation asset ${asset} is not one of this name's assets (${assets.join(", ")})` }, 400);
    const requirement = {
      scheme: "exact", network: PAYEE_NETWORK, asset, amount: "0", payTo: job.input.seller.accountId,
      extra: { erc8004: { registry: `eip155:${HEDERA_TESTNET_CHAIN_ID}:${ERC8004_TESTNET.identityRegistry}`, agentId: job.agentId, delegation: d as never } },
    };
    let report;
    try {
      report = await checkRequirement(getCheckCtx(), requirement, job.input.endpoint);
    } catch (e) {
      return c.json({ error: `check failed: ${errorMessage(e)}` }, 503);
    }
    const a = report.erc8478;
    if (a.outcome !== "verified-delegation") {
      return c.json({ error: `delegation not accepted: ${a.outcome}${a.delegationRule ? ` (${a.delegationRule})` : ""}${a.notRead ? ` (not read: ${a.notRead})` : ""}`, erc8478: a }, a.outcome === "not-read" ? 503 : 400);
    }
    const fresh = await ctx.store.get(job.id);
    const kept = {
      value: d as { message: Record<string, string>; signature: `0x${string}` },
      validUntil: new Date(Number((d.message as { validUntil: string }).validUntil) * 1000).toISOString(),
      checkedAt: report.checkedAt, readAt: report.readAt.map((x) => `${x.chain}@${x.block}`),
    };
    fresh!.delegations = { ...(fresh!.delegations ?? {}), [asset]: kept };
    // `delegation` stays the USDC one (the fixtures serve it), or the only one.
    if (asset === ctx.usdcTokenId || !fresh!.delegation) fresh!.delegation = kept;
    await ctx.store.save(fresh!);
    return c.json(publicJob(fresh!), 200);
  });
  mountPublic(app, ctx, {
    checkPriceUsd: formatUnits(CHECK_PRICE_ATOMIC, 6),
    getCheckCtx, watch, publicBaseUrl: opts.publicBaseUrl ?? "https://api.paidcheck.dev", self: opts.self, economy: opts.economy,
    fixturePaths: opts.fixtures ? { honest: "/fixtures/weather", impostor: "/fixtures/impostor/weather" } : undefined,
  });
  // After mountPublic: its CORS middleware for /public/* must run before /public/board.
  mountBoard(app, getCheckCtx, {
    file: opts.boardFile ?? process.env.BOARD_FILE?.trim() ?? "data/board.json",
    scan: opts.boardScan ?? false,
    everyMs: () => opts.economy?.boardEveryMs() ?? 30 * 60_000,
    probes,
  });

  /** Runs between verify and settle: records which payment this is, does no work. */
  app.post("/mint/:id/pay", async (c) => {
    const job = (await ctx.store.get(c.req.param("id")))!;
    const header = c.req.header("payment-signature") ?? c.req.header("x-payment");
    if (!header) return c.json({ error: "payment required" }, 402);
    const payload = decodePaymentSignatureHeader(header);
    const txB64 = (payload.payload as { transaction?: string }).transaction;
    const txId = txB64 ? Transaction.fromBytes(Buffer.from(txB64, "base64")).transactionId?.toString() : undefined;
    job.payment = {
      // Whoever signed the transfer pays, not necessarily the seller; confirmed later on the
      // mirror node before the revenue line or any refund.
      state: "settling", txId: txId ?? "unknown",
      payer: (txB64 && payerFromSignedTransfer(txB64, ctx.usdcTokenId)) || job.input.seller.accountId,
      amountAtomic: payload.accepted.amount, at: new Date().toISOString(),
    };
    await ctx.store.save(job);
    return c.json({ status: "settling" }, 200);
  });

  return { app, sweep, kick, fees, watch };
}
