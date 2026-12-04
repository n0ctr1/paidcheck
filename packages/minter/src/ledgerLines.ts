import { formatEther } from "viem";
import { ethUsd, hbarUsd, submitOnce, toUsd, type LedgerEntry, type PriceRef } from "@paidcheck/ledger";
import type { MinterContext } from "./context.js";
import type { MintJob } from "./types.js";

export interface Prices {
  eth: PriceRef;
  hbar: PriceRef;
}

export async function currentPrices(ctx: MinterContext): Promise<Prices> {
  const [eth, hbar] = await Promise.all([ethUsd(ctx.sepolia.pc), hbarUsd(ctx.mirrorUrl)]);
  return { eth, hbar };
}

/** Gas cost of a mined job transaction as a ledger line (native units + USD). */
export function gasLine(job: MintJob, key: string, prices: Prices): LedgerEntry {
  const tx = job.txs[key]!;
  const wei = BigInt(tx.gasUsed!) * BigInt(tx.effectiveGasPrice!);
  const px = tx.chain === "sepolia" ? prices.eth : prices.hbar;
  return {
    v: 1, k: `${job.id}:cost:${key}`, t: "cost", tag: "operational", item: `${tx.chain}.gas:${key}`,
    // Hedera JSON-RPC reports value and gas price in weibar (18 decimals), like wei.
    amt: formatEther(wei), unit: tx.chain === "sepolia" ? "ETH" : "HBAR", usd: toUsd(wei, 18, px.usd), px, job: job.id, ref: tx.hash,
  };
}

export function fundingLine(job: MintJob, key: string, prices: Prices): LedgerEntry {
  const tx = job.txs[key]!;
  const value = BigInt(tx.value ?? "0");
  return {
    v: 1, k: `${job.id}:funding:${key}`, t: "funding", tag: "operational", item: "seller gas for setAgentWallet",
    amt: formatEther(value), unit: "HBAR", usd: toUsd(value, 18, prices.hbar.usd), px: prices.hbar, job: job.id,
    ref: tx.hash, from: job.input.seller.accountId,
  };
}

/** Writes ledger lines at most once each (idempotency key + mirror reconciliation). */
export async function writeLines(ctx: MinterContext, job: MintJob, lines: LedgerEntry[]) {
  for (const line of lines) {
    await submitOnce(ctx.hcs, ctx.topics.ledger, line, job.hcs[line.k], async (i) => {
      job.hcs[line.k] = i;
      await ctx.store.save(job);
    });
  }
}
