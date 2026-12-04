import { withRetry } from "@paidcheck/hedera";
import type { LedgerEntry } from "@paidcheck/ledger";
import { formatUnits } from "@paidcheck/ledger";
import type { MinterContext } from "./context.js";
import { writeLines } from "./ledgerLines.js";
import type { MintJob } from "./types.js";

/** Hedera transaction id "0.0.x@s.n" -> mirror node form "0.0.x-s-n". */
export const mirrorTxId = (id: string) => id.replace("@", "-").replace(/\.(\d+)$/, "-$1");

/**
 * Reconcile before retrying a payment: asks the mirror node whether an earlier payment
 * transaction reached consensus. Returns "settled", "failed" or "unknown" (not found yet,
 * still inside its validity window).
 */
export async function paymentOutcome(ctx: MinterContext, txId: string): Promise<"settled" | "failed" | "unknown"> {
  const res = await withRetry(() => fetch(`${ctx.mirrorUrl.replace(/\/$/, "")}/api/v1/transactions/${mirrorTxId(txId)}`), { what: "payment lookup" });
  if (res.status === 404) {
    const validStart = Number(txId.split("@")[1]?.split(".")[0] ?? "0");
    // Hedera's maximum transaction valid duration is 180 s; add mirror lag.
    return Date.now() / 1000 > validStart + 240 ? "failed" : "unknown";
  }
  if (!res.ok) return "unknown";
  const d = (await res.json()) as { transactions: { result: string }[] };
  return d.transactions.some((t) => t.result === "SUCCESS") ? "settled" : "failed";
}

/** Revenue line for a settled payment; tagged fixture when paid by paidcheck's own test seller. */
export async function recordRevenue(ctx: MinterContext, job: MintJob) {
  const p = job.payment!;
  const line: LedgerEntry = {
    v: 1, k: `${job.id}:revenue`, t: "revenue",
    tag: ctx.fixturePayers.has(p.payer) ? "fixture" : "real",
    item: "mint", amt: formatUnits(BigInt(p.amountAtomic), 6), unit: "USDC", usd: formatUnits(BigInt(p.amountAtomic), 6),
    job: job.id, ref: p.settledTx ?? p.txId, from: p.payer,
  };
  await writeLines(ctx, job, [line]);
}
