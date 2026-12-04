import { isTransient } from "@paidcheck/hedera";
import type { MinterContext } from "./context.js";
import { MintInputError, TerminalError, errorMessage } from "./errors.js";
import { awaitWallet, mintSteps } from "./mint.js";
import { finalizeSteps } from "./finalize.js";
import { recordRevenue } from "./payment.js";
import { refundSteps } from "./refund.js";
import type { MintJob } from "./types.js";

/**
 * A job fails terminally on a non-retryable error (bad input found at mint time, a reverted
 * transaction, a failed binding check) or after MAX_ATTEMPTS attempts with transient errors.
 * A terminal failure after payment always ends in a full refund.
 */
export const MAX_ATTEMPTS = 3;

export function isTerminal(e: unknown): boolean {
  if (e instanceof TerminalError || e instanceof MintInputError) return true;
  const msg = errorMessage(e);
  return /reverted/i.test(msg) && !isTransient(e);
}

export interface JobSteps {
  mint(ctx: MinterContext, job: MintJob): Promise<void>;
  awaitWallet(ctx: MinterContext, job: MintJob): Promise<"set" | "waiting" | "expired">;
  finalize(ctx: MinterContext, job: MintJob): Promise<void>;
  refund(ctx: MinterContext, job: MintJob): Promise<void>;
  revenue(ctx: MinterContext, job: MintJob): Promise<void>;
}

export const defaultSteps: JobSteps = {
  mint: mintSteps,
  awaitWallet,
  finalize: finalizeSteps,
  refund: refundSteps,
  revenue: recordRevenue,
};

function forced(ctx: MinterContext, stage: string) {
  if (ctx.forceFail === stage) throw new TerminalError(`forced failure at ${stage} (MINT_FORCE_FAIL)`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Drives a paid job as far as it can go: paid -> minting -> awaiting_wallet -> finalizing ->
 * done, or -> refunding -> refunded. Returns when done, refunded, expired, or waiting for the
 * seller. Safe to call again at any time (after a crash, from a poller): every step resumes.
 * A failing refund throws and is retried by the next call; it never gives up.
 */
export async function runJob(ctx: MinterContext, job: MintJob, steps: JobSteps = defaultSteps): Promise<MintJob> {
  const save = () => ctx.store.save(job);
  for (;;) {
    const stage = job.status;
    try {
      switch (stage) {
        case "paid":
          await steps.revenue(ctx, job);
          job.status = "minting";
          await save();
          continue;
        case "minting":
          forced(ctx, "mint");
          await steps.mint(ctx, job);
          job.status = "awaiting_wallet";
          job.awaitingSince = new Date().toISOString();
          await save();
          continue;
        case "awaiting_wallet": {
          const w = await steps.awaitWallet(ctx, job);
          if (w === "waiting") return job;
          job.status = w === "set" ? "finalizing" : "expired";
          await save();
          if (w === "expired") return job;
          continue;
        }
        case "finalizing":
          forced(ctx, "finalize");
          await steps.finalize(ctx, job);
          job.status = "done";
          job.error = undefined;
          await save();
          return job;
        case "refunding":
          await steps.refund(ctx, job);
          job.status = "refunded";
          await save();
          return job;
        default:
          return job;
      }
    } catch (e) {
      const msg = errorMessage(e);
      job.error = msg;
      // Bookkeeping (revenue line) and refunds are retried by the next call, never refunded/abandoned.
      if (stage === "refunding" || stage === "paid") {
        await save();
        throw e;
      }
      job.attempts = (job.attempts ?? 0) + 1;
      const terminal = isTerminal(e) || job.attempts >= MAX_ATTEMPTS;
      job.failures = [...(job.failures ?? []), { step: stage, error: msg, terminal, at: new Date().toISOString() }];
      if (terminal) job.status = "refunding";
      await save();
      if (!terminal) await sleep(ctx.retryBaseMs * 3 ** (job.attempts - 1));
    }
  }
}
