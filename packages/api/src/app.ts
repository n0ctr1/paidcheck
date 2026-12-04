import { Hono, type MiddlewareHandler } from "hono";
import { Transaction } from "@hiero-ledger/sdk";
import { x402ResourceServer } from "@x402/core/server";
import { decodePaymentResponseHeader, decodePaymentSignatureHeader, type FacilitatorClient } from "@x402/core/http";
import { paymentMiddleware } from "@x402/hono";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import {
  JobStore,
  MintInputError,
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
} from "@paidcheck/minter";
import type { CheckContext } from "@paidcheck/readers";
import { CHECK_PRICE_ATOMIC, CheckStore, afterCheckSettled, checkContextFrom, checkHandler, writeCheckRevenue, type CheckRecord } from "./check.js";
import { mountFixtures, type FixtureConfig } from "@paidcheck/fixtures";
import { mountPublic } from "./public.js";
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
  /** Demo fixtures (honest seller and impostor), when their identity exists. */
  fixtures?: FixtureConfig;
  /** Public origin of the API and paidcheck's own identity, for GET /public/state. */
  publicBaseUrl?: string;
  self?: { agentId: string; name: string };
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
    quote: job.quote,
    verdict: job.verdict,
    payment: job.payment && { state: job.payment.state, payer: job.payment.payer, tx: job.payment.settledTx ?? job.payment.txId },
    refund: job.refund && { state: job.refund.state, tx: job.refund.txId, amountAtomic: job.refund.amountAtomic },
    failures: job.failures,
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

  /** Resume every unfinished paid job; check waiting jobs for the seller's setAgentWallet. */
  const sweep = async () => {
    for (const job of await ctx.store.list()) if (ACTIVE.has(job.status)) kick(job.id);
    for (const r of await checks.pending()) {
      if (r.payment.settledTx) await writeCheckRevenue(ctx, checks, r).catch((e) => console.error(`check ${r.id}: ${errorMessage(e)}`));
    }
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

  const server = new x402ResourceServer(opts.facilitator).register(NETWORK, new ExactHederaScheme());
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
        accepts: {
          scheme: "exact",
          network: NETWORK,
          payTo: ctx.operatorAccountId,
          maxTimeoutSeconds: 60,
          price: { amount: CHECK_PRICE_ATOMIC.toString(), asset: ctx.usdcTokenId },
        },
        description: "paidcheck /check: is this x402 payTo the agent's? ERC-8478 + ENS + Hedera profile",
        mimeType: "application/json",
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
  app.use("/check", checkBookkeeping, paid);
  if (opts.fixtures) mountFixtures(app, server, opts.fixtures);
  let checkCtx: CheckContext | undefined;
  const getCheckCtx = () => (checkCtx ??= opts.checkCtx ?? checkContextFrom(ctx));
  app.post("/check", checkHandler(ctx, getCheckCtx));
  mountPublic(app, ctx, {
    checkPriceUsd: formatUnits(CHECK_PRICE_ATOMIC, 6),
    getCheckCtx, publicBaseUrl: opts.publicBaseUrl ?? "https://api.paidcheck.dev", self: opts.self,
    fixturePaths: opts.fixtures ? { honest: "/fixtures/weather", impostor: "/fixtures/impostor/weather" } : undefined,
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

  return { app, sweep, kick };
}
