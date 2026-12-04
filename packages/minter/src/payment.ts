import { withRetry } from "@paidcheck/hedera";
import { formatUnits, type LedgerEntry } from "@paidcheck/ledger";
import type { MinterContext } from "./context.js";
import { writeLines } from "./ledgerLines.js";
import type { MintJob } from "./types.js";

/** Hedera transaction id "0.0.x@s.n" -> mirror node form "0.0.x-s-n". */
export const mirrorTxId = (id: string) => id.replace("@", "-").replace(/\.(\d+)$/, "-$1");

/**
 * Did a Hedera transaction reach consensus? "settled" (SUCCESS), "failed" (failed, or not
 * found after its validity window closed: it can never execute), "unknown" (not found yet).
 */
export async function hederaTxOutcome(mirrorUrl: string, txId: string): Promise<"settled" | "failed" | "unknown"> {
  const res = await withRetry(() => fetch(`${mirrorUrl.replace(/\/$/, "")}/api/v1/transactions/${mirrorTxId(txId)}`), { what: "tx lookup" });
  if (res.status === 404) {
    const validStart = Number(txId.split("@")[1]?.split(".")[0] ?? "0");
    // Hedera's maximum transaction valid duration is 180 s; add mirror lag.
    return Date.now() / 1000 > validStart + 240 ? "failed" : "unknown";
  }
  if (!res.ok) return "unknown";
  const d = (await res.json()) as { transactions: { result: string }[] };
  return d.transactions.some((t) => t.result === "SUCCESS") ? "settled" : "failed";
}

/** Reconcile before retrying a payment: did the earlier payment transaction settle? */
export const paymentOutcome = (ctx: MinterContext, txId: string) => hederaTxOutcome(ctx.mirrorUrl, txId);

export const paymentTag = (ctx: MinterContext, payer: string) => (ctx.fixturePayers.has(payer) ? "fixture" : "real");

/** Revenue line for a settled payment; tagged fixture when paid by paidcheck's own test seller. */
export async function recordRevenue(ctx: MinterContext, job: MintJob) {
  const p = job.payment!;
  const amount = formatUnits(BigInt(p.amountAtomic), 6);
  const line: LedgerEntry = {
    v: 1, k: `${job.id}:revenue`, t: "revenue", tag: paymentTag(ctx, p.payer),
    item: "mint", amt: amount, unit: "USDC", usd: amount, job: job.id, ref: p.settledTx ?? p.txId, from: p.payer,
  };
  await writeLines(ctx, job, [line]);
}
