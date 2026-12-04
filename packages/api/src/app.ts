import { Hono, type MiddlewareHandler } from "hono";
import { Transaction } from "@hiero-ledger/sdk";
import { x402ResourceServer } from "@x402/core/server";
import { decodePaymentResponseHeader, decodePaymentSignatureHeader, type FacilitatorClient } from "@x402/core/http";
import { paymentMiddleware } from "@x402/hono";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import {
  MintInputError,
  NotReadyError,
  finalize,
  paymentOutcome,
  prepare,
  recordRevenue,
  validateInput,
  type MintInput,
  type MintJob,
  type MinterContext,
} from "@paidcheck/minter";
import { SerialQueue } from "./queue.js";

export const NETWORK = "hedera:testnet";
export const MINT_PAYMENT_TIMEOUT_SECONDS = 120;

export interface AppOptions {
  facilitator: FacilitatorClient;
  /** Override the paid work (tests). Defaults to finalize(). */
  finalizeFn?: (ctx: MinterContext, job: MintJob) => Promise<MintJob>;
  /** Skip background prepare (tests). */
  autoPrepare?: boolean;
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
    txs: Object.fromEntries(Object.entries(job.txs).map(([k, t]) => [k, { chain: t.chain, hash: t.hash, status: t.status }])),
  };
}

export function createApp(ctx: MinterContext, opts: AppOptions) {
  const app = new Hono();
  const queue = new SerialQueue();
  const doFinalize = opts.finalizeFn ?? finalize;

  const runPrepare = (job: MintJob) =>
    queue.run(() => prepare(ctx, job)).catch((e) => console.error(`prepare ${job.id} failed:`, e instanceof Error ? e.message : e));

  app.get("/health", (c) => c.json({ ok: true, network: NETWORK }));

  app.post("/mint/prepare", async (c) => {
    const input = (await c.req.json()) as MintInput;
    const name = `${input.label}.${ctx.parentName}`;
    try {
      await validateInput(input, ctx.parentName, ctx.sepolia.wallet.chain.id, ctx.mirrorUrl);
    } catch (e) {
      if (e instanceof MintInputError) return c.json({ error: e.message }, 400);
      throw e;
    }
    const job = await ctx.store.create(name, input);
    if (job.status === "preparing" && opts.autoPrepare !== false) void runPrepare(job);
    return c.json(publicJob(job), 202);
  });

  app.get("/mint/:id", async (c) => {
    const job = await ctx.store.get(c.req.param("id"));
    return job ? c.json(publicJob(job)) : c.json({ error: "not found" }, 404);
  });

  /** Resume a job whose prepare stopped (crash or transient error). Free. */
  app.post("/mint/:id/resume", async (c) => {
    const job = await ctx.store.get(c.req.param("id"));
    if (!job) return c.json({ error: "not found" }, 404);
    if (job.status === "preparing") void runPrepare(job);
    return c.json(publicJob(job), 202);
  });

  // --- paid finalize: guard -> settlement bookkeeping -> x402 (verify, handler, settle) ---

  /**
   * Before any 402 or payment: the job must be prepared, and an earlier payment must be
   * reconciled first so a retry can never be charged twice.
   */
  const guard: MiddlewareHandler = async (c, next) => {
    const job = await ctx.store.get(c.req.param("id") ?? "");
    if (!job) return c.json({ error: "not found" }, 404);
    if (job.payment?.state === "settling") {
      const outcome = await paymentOutcome(ctx, job.payment.txId);
      if (outcome === "settled") {
        job.payment.state = "settled";
        await ctx.store.save(job);
        job.status = "settled";
        await recordRevenue(ctx, job);
        await ctx.store.save(job);
      } else if (outcome === "failed") {
        job.payment.state = "failed";
        await ctx.store.save(job);
      } else {
        return c.json({ error: "an earlier payment is still being settled, retry later", job: publicJob(job) }, 409);
      }
    }
    if (job.payment?.state === "settled" || job.status === "settled") return c.json({ error: "already paid", job: publicJob(job) }, 409);
    if (!job.quote || !["prepared", "finalizing", "finalized"].includes(job.status)) {
      return c.json({ error: `job is ${job.status}`, job: publicJob(job) }, 409);
    }
    await next();
  };

  /** After x402 settles (or not): record the outcome and the revenue line. */
  const bookkeeping: MiddlewareHandler = async (c, next) => {
    await next();
    const job = await ctx.store.get(c.req.param("id") ?? "");
    if (!job?.payment || job.payment.state !== "settling") return;
    const header = c.res.headers.get("PAYMENT-RESPONSE") ?? c.res.headers.get("X-PAYMENT-RESPONSE");
    const settle = header ? decodePaymentResponseHeader(header) : null;
    if (c.res.status < 300 && settle?.success) {
      job.payment.state = "settled";
      job.payment.settledTx = settle.transaction;
      if (settle.payer) job.payment.payer = settle.payer;
      job.status = "settled";
      await ctx.store.save(job);
      await recordRevenue(ctx, job).catch((e) => console.error(`revenue line for ${job.id} pending:`, e));
    } else if (c.res.status >= 400) {
      // Settle failed or was skipped. The guard reconciles on the next attempt.
      console.warn(`payment for ${job.id} not settled (HTTP ${c.res.status})`);
    }
  };

  const server = new x402ResourceServer(opts.facilitator).register(NETWORK, new ExactHederaScheme());
  const paid = paymentMiddleware(
    {
      "POST /mint/:id/finalize": {
        accepts: {
          scheme: "exact",
          network: NETWORK,
          payTo: ctx.operatorAccountId,
          maxTimeoutSeconds: MINT_PAYMENT_TIMEOUT_SECONDS,
          price: async (rc) => {
            const id = rc.path.split("/")[2] ?? "";
            const job = await ctx.store.get(id);
            if (!job?.quote) throw new Error("no quote for job");
            return { amount: job.quote.usdcAtomic, asset: ctx.usdcTokenId };
          },
        },
        description: "paidcheck /mint: bind an agent's payee to its ENS name (finalize)",
        mimeType: "application/json",
      },
    },
    server,
  );

  app.use("/mint/:id/finalize", guard, bookkeeping, paid);

  app.post("/mint/:id/finalize", async (c) => {
    const job = (await ctx.store.get(c.req.param("id")))!;
    // Persist which payment this is before settle can run, for reconciliation.
    const header = c.req.header("payment-signature") ?? c.req.header("x-payment");
    if (header) {
      const payload = decodePaymentSignatureHeader(header);
      const txB64 = (payload.payload as { transaction?: string }).transaction;
      const txId = txB64 ? Transaction.fromBytes(Buffer.from(txB64, "base64")).transactionId?.toString() : undefined;
      job.payment = {
        state: "settling", txId: txId ?? "unknown", payer: String((payload as { payer?: string }).payer ?? job.input.seller.accountId),
        amountAtomic: payload.accepted.amount, at: new Date().toISOString(),
      };
      await ctx.store.save(job);
    }
    try {
      const done = await queue.run(() => doFinalize(ctx, job));
      return c.json(publicJob(done), 200);
    } catch (e) {
      // Any non-2xx response cancels settlement in @x402/hono: no work, no charge.
      const fresh = await ctx.store.get(job.id);
      if (fresh?.payment?.state === "settling") {
        fresh.payment.state = "failed";
        await ctx.store.save(fresh);
      }
      if (e instanceof NotReadyError) return c.json({ error: e.message, checks: e.checks }, 409);
      return c.json({ error: e instanceof Error ? e.message.split("\n")[0] : String(e) }, 500);
    }
  });

  return app;
}
