import { TokenId, Transaction, TransferTransaction } from "@hiero-ledger/sdk";
import { withRetry } from "@paidcheck/hedera";
import { formatUnits, type LedgerEntry } from "@paidcheck/ledger";
import type { MinterContext } from "./context.js";
import { writeLines } from "./ledgerLines.js";
import type { IncomingPayment } from "./refund.js";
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

/**
 * The account a signed x402 "exact" Hedera payment debits: the single negative transfer of
 * `tokenId` in the payload's TransferTransaction. The facilitator only adds its signature as
 * fee payer, so the debited account is the payer, whoever the seller in the request is.
 * Null when the bytes are not such a transfer.
 */
/** Hedera's native asset in x402 (HBAR, in tinybar). */
export const HBAR_ASSET = "0.0.0";

export function payerFromSignedTransfer(txB64: string, tokenId: string): string | null {
  let tx: Transaction;
  try {
    tx = Transaction.fromBytes(Buffer.from(txB64, "base64"));
  } catch {
    return null;
  }
  if (!(tx instanceof TransferTransaction)) return null;
  // HBAR (asset "0.0.0"): the transfer list itself; fees are paid by the facilitator outside it.
  if (tokenId === HBAR_ASSET) {
    const debits = [...tx.hbarTransfers.keys()].filter((account) => tx.hbarTransfers.get(account)!.isNegative());
    return debits.length === 1 ? debits[0]!.toString() : null;
  }
  const moves = tx.tokenTransfers.get(TokenId.fromString(tokenId));
  if (!moves) return null;
  const debits = [...moves.keys()].filter((account) => moves.get(account)!.isNegative());
  return debits.length === 1 ? debits[0]!.toString() : null;
}

/**
 * Mirror node view of a settled payment: the USDC credited to `payTo` in transaction `txId`
 * and the single account it was debited from. Null while the transaction is not visible
 * or did not succeed.
 */
export async function mirrorIncomingPayment(mirrorUrl: string, txId: string, tokenId: string, payTo: string): Promise<IncomingPayment | null> {
  const res = await withRetry(() => fetch(`${mirrorUrl.replace(/\/$/, "")}/api/v1/transactions/${mirrorTxId(txId)}`), { what: "payment lookup" });
  if (res.status === 404 || !res.ok) return null;
  const d = (await res.json()) as {
    transactions: {
      result: string; transaction_id?: string;
      transfers?: { account: string; amount: number }[];
      token_transfers?: { token_id: string; account: string; amount: number }[];
    }[];
  };
  const tx = d.transactions.find((t) => t.result === "SUCCESS");
  if (!tx) return null;
  // HBAR: the mirror node's `transfers` also hold the fees, debited from the transaction's fee
  // payer (the facilitator) and credited to the node and fee accounts. The payer is the one
  // other debited account.
  const feePayer = tx.transaction_id?.split("-")[0];
  const moves = tokenId === HBAR_ASSET
    ? (tx.transfers ?? []).filter((t) => t.account !== feePayer)
    : (tx.token_transfers ?? []).filter((t) => t.token_id === tokenId);
  const credited = moves.filter((t) => t.account === payTo && t.amount > 0).reduce((a, t) => a + BigInt(t.amount), 0n);
  const debits = moves.filter((t) => t.amount < 0);
  if (credited === 0n || debits.length !== 1) return null;
  return { payer: debits[0]!.account, amountAtomic: credited };
}

/**
 * Pins the payer (and the amount actually received) to what the mirror node shows for the
 * settled payment, before anything is written to the ledger or refunded. Throws a transient
 * error while the transfer is not visible yet; the paid and refunding stages are retried.
 */
export async function confirmPayer(ctx: MinterContext, job: MintJob) {
  const p = job.payment!;
  if (p.payerConfirmed) return;
  const seen = await ctx.payout.incoming(p.settledTx ?? p.txId);
  if (!seen) throw new Error(`payment ${p.settledTx ?? p.txId} not visible on the mirror node yet`);
  p.payer = seen.payer;
  p.amountAtomic = seen.amountAtomic.toString();
  p.payerConfirmed = true;
  await ctx.store.save(job);
}

/** Reconcile before retrying a payment: did the earlier payment transaction settle? */
export const paymentOutcome = (ctx: MinterContext, txId: string) => hederaTxOutcome(ctx.mirrorUrl, txId);

export const paymentTag = (ctx: MinterContext, payer: string) => (ctx.fixturePayers.has(payer) ? "fixture" : "real");

/** Revenue line for a settled payment; tagged fixture when paid by paidcheck's own test seller. */
export async function recordRevenue(ctx: MinterContext, job: MintJob) {
  await confirmPayer(ctx, job);
  const p = job.payment!;
  const amount = formatUnits(BigInt(p.amountAtomic), 6);
  const line: LedgerEntry = {
    v: 1, k: `${job.id}:revenue`, t: "revenue", tag: paymentTag(ctx, p.payer),
    item: "mint", amt: amount, unit: "USDC", usd: amount, job: job.id, ref: p.settledTx ?? p.txId, from: p.payer,
  };
  await writeLines(ctx, job, [line]);
}
