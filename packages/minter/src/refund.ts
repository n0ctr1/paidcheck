import {
  AccountId,
  Client,
  TokenId,
  Transaction,
  TransactionId,
  TransferTransaction,
} from "@hiero-ledger/sdk";
import { encodeFunctionData, isAddressEqual } from "viem";
import { labelId, userRegistryAbi } from "@paidcheck/ens-v2";
import { formatUnits, type LedgerEntry } from "@paidcheck/ledger";
import type { MinterContext } from "./context.js";
import { sendOnce } from "./txlog.js";
import { currentPrices, gasLine, writeLines } from "./ledgerLines.js";
import { confirmPayer, hederaTxOutcome, mirrorIncomingPayment, paymentTag } from "./payment.js";
import type { MintJob } from "./types.js";

/** A settled USDC transfer into the operator, as the mirror node recorded it. */
export interface IncomingPayment {
  /** The account the USDC was debited from: who paid, and who gets any refund. */
  payer: string;
  amountAtomic: bigint;
}

/** USDC transfers of the operator account: refunds out, and lookups of payments in. */
export interface Payout {
  /** Builds and signs a transfer without submitting it. */
  build(to: string, amountAtomic: bigint, memo: string): Promise<{ txId: string; bytes: string }>;
  /** Submits signed bytes; a duplicate of an executed transaction is not an error. */
  submit(bytes: string): Promise<void>;
  outcome(txId: string): Promise<"settled" | "failed" | "unknown">;
  /**
   * The payment into the operator made by a settled transaction, in `asset` (default USDC;
   * "0.0.0" = HBAR); null if not visible yet.
   */
  incoming(txId: string, asset?: string): Promise<IncomingPayment | null>;
}

export class HtsPayout implements Payout {
  constructor(
    private readonly client: Client,
    private readonly operatorId: string,
    private readonly tokenId: string,
    private readonly mirrorUrl: string,
  ) {}

  async build(to: string, amountAtomic: bigint, memo: string) {
    const token = TokenId.fromString(this.tokenId);
    const tx = new TransferTransaction()
      .addTokenTransfer(token, AccountId.fromString(this.operatorId), -Number(amountAtomic))
      .addTokenTransfer(token, AccountId.fromString(to), Number(amountAtomic))
      .setTransactionId(TransactionId.generate(this.operatorId))
      .setTransactionMemo(memo)
      .freezeWith(this.client);
    await tx.signWithOperator(this.client);
    return { txId: tx.transactionId!.toString(), bytes: Buffer.from(tx.toBytes()).toString("base64") };
  }

  async submit(bytes: string) {
    try {
      const resp = await Transaction.fromBytes(Buffer.from(bytes, "base64")).execute(this.client);
      await resp.getReceipt(this.client);
    } catch (e) {
      if (!/DUPLICATE_TRANSACTION/.test(String(e))) throw e;
    }
  }

  outcome(txId: string) {
    return hederaTxOutcome(this.mirrorUrl, txId);
  }

  incoming(txId: string, asset?: string) {
    return mirrorIncomingPayment(this.mirrorUrl, txId, asset ?? this.tokenId, this.operatorId);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Test hook: exit right after the refund transaction is persisted and submitted. */
function crashPoint() {
  if (process.env.MINT_CRASH_AFTER_BROADCAST === "refund") {
    console.error("[crash-test] exiting after submitting the refund");
    process.exit(137);
  }
}

async function waitOutcome(ctx: MinterContext, txId: string, tries = 20, delayMs = 3_000) {
  for (let i = 0; i < tries; i++) {
    const o = await ctx.payout.outcome(txId);
    if (o !== "unknown") return o;
    await sleep(delayMs);
  }
  return "unknown" as const;
}

/**
 * Full refund of a settled payment, exactly once. The signed transfer is persisted before it
 * is submitted; a resumed refund first asks the mirror node about that transaction and only
 * builds a new one once the old one provably cannot execute (failed, or expired unseen).
 */
export async function refundPayment(ctx: MinterContext, job: MintJob, opts = { tries: 20, delayMs: 3_000 }) {
  const p = job.payment;
  if (!p || p.state !== "settled") throw new Error(`job ${job.id} has no settled payment to refund`);
  if (job.refund?.state === "done") return;
  if (!job.refund) await confirmPayer(ctx, job);

  if (job.refund) {
    const o = await ctx.payout.outcome(job.refund.txId);
    if (o === "settled") {
      job.refund.state = "done";
      await ctx.store.save(job);
      return;
    }
    if (o === "unknown") {
      await ctx.payout.submit(job.refund.bytes);
    } else {
      job.refund = undefined;
      await ctx.store.save(job);
    }
  }
  if (!job.refund) {
    const amount = BigInt(p.amountAtomic);
    const built = await ctx.payout.build(p.payer, amount, `paidcheck refund ${job.id}`);
    job.refund = { state: "sent", ...built, amountAtomic: p.amountAtomic, to: p.payer, at: new Date().toISOString() };
    await ctx.store.save(job);
    await ctx.payout.submit(built.bytes);
    crashPoint();
  }
  const o = await waitOutcome(ctx, job.refund.txId, opts.tries, opts.delayMs);
  if (o === "settled") {
    job.refund.state = "done";
    await ctx.store.save(job);
    return;
  }
  if (o === "failed") {
    job.refund = undefined;
    await ctx.store.save(job);
    throw new Error("refund transaction failed; a new one will be built on the next attempt");
  }
  throw new Error("refund not confirmed yet; will check again");
}

/**
 * After a refund the seller must not keep a paidcheck name: unregister the subname if this
 * job registered it (the operator holds UNREGISTER on the parent's UserRegistry). An agent
 * already transferred stays with the seller, but its registration file then names an ENS
 * name that no longer exists, there is no verdict and no paidcheck:bound, so it never checks.
 */
export async function revokeName(ctx: MinterContext, job: MintJob) {
  if (!job.txs["sepolia.registerName"]) return;
  const id = labelId(job.input.label);
  const owner = await ctx.sepolia.pc.readContract({ address: ctx.userRegistry, abi: userRegistryAbi, functionName: "getOwner", args: [id] });
  if (!job.txs["sepolia.unregisterName"] && !isAddressEqual(owner, job.input.seller.evm)) return;
  await sendOnce(ctx.sepolia, ctx.store, job, "sepolia.unregisterName", {
    to: ctx.userRegistry, data: encodeFunctionData({ abi: userRegistryAbi, functionName: "unregister", args: [id] }),
  });
}

export function refundLine(ctx: MinterContext, job: MintJob): LedgerEntry {
  const r = job.refund!;
  const amount = formatUnits(BigInt(r.amountAtomic), 6);
  return {
    v: 1, k: `${job.id}:refund`, t: "refund", tag: paymentTag(ctx, r.to), item: "mint refund",
    amt: amount, unit: "USDC", usd: amount, job: job.id, ref: r.txId, from: r.to,
  };
}

/** Refund, revoke, and the refund line (plus the revoke's gas) on the ledger. */
export async function refundSteps(ctx: MinterContext, job: MintJob) {
  await refundPayment(ctx, job);
  await revokeName(ctx, job);
  const lines = [refundLine(ctx, job)];
  if (job.txs["sepolia.unregisterName"]) lines.push(gasLine(job, "sepolia.unregisterName", await currentPrices(ctx)));
  await writeLines(ctx, job, lines);
}

/**
 * Closes a job that will never be paid (tests, and jobs of the old prepare-before-payment
 * flow): revokes the name and writes a zero-amount note so the job's cost lines on the
 * ledger are explained as test artifacts rather than missing revenue.
 */
export async function retireUnpaidJob(ctx: MinterContext, job: MintJob, reason: string) {
  if (job.payment?.state === "settled" || job.payment?.state === "settling") throw new Error(`job ${job.id} has a payment; refund it instead`);
  await revokeName(ctx, job);
  const lines: LedgerEntry[] = [];
  if (job.txs["sepolia.unregisterName"]) lines.push(gasLine(job, "sepolia.unregisterName", await currentPrices(ctx)));
  lines.push({
    v: 1, k: `${job.id}:note:retired`, t: "note", tag: "fixture", item: `test artifact, never paid: ${reason}`.slice(0, 200),
    amt: "0", unit: "USD", usd: "0", job: job.id,
  });
  await writeLines(ctx, job, lines);
  job.status = "abandoned";
  await ctx.store.save(job);
}
