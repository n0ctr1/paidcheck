import { buildQuote, type CostItem, type Quote } from "@paidcheck/economy";
import { getMirrorAccount } from "@paidcheck/hedera";
import { toUsd } from "@paidcheck/ledger";
import type { MinterContext } from "./context.js";
import { currentPrices, fundingLine, gasLine } from "./ledgerLines.js";
import { MINT_TX_KEYS, SET_AGENT_WALLET_GAS } from "./mint.js";
import type { MintJob } from "./types.js";

/**
 * Gas per step when no earlier job measured it. Values are gasUsed from the M2 live runs
 * (jobs 6bc3a516826028a5, 2659bc3dd009c9a7, 5d902917bd1c9306; finalize from the first paid
 * mint, 5cf3315a94ff50bd); on Hedera the receipt's gasUsed equals what the mirror node reports
 * as charged (checked against /api/v1/contracts/results/{hash}). fundSeller is not measured yet.
 */
export const GAS_BOOTSTRAP: Record<string, bigint> = {
  "hedera.register": 106_883n,
  "hedera.setAgentURI": 514_401n,
  "sepolia.deployResolver": 3_198_949n,
  "sepolia.registerName": 385_333n,
  "hedera.transferAgent": 46_392n,
  "sepolia.finalize": 626_533n,
  "hedera.fundSeller": 30_000n,
};
/** HCS submissions in one mint: revenue, ~8 cost/funding lines, 2 HCS fee lines, verdict, refund headroom. */
const HCS_MESSAGES_PER_MINT = 13n;
/** ConsensusSubmitMessage is ~$0.0001; bootstrap in tinybar until a fee is measured. */
/** Largest HCS submit fee measured on testnet (a ~650-byte message), Dec 2026. */
const HCS_FEE_TINYBAR_BOOTSTRAP = 1_100_000n;

const QUOTED_KEYS = [...MINT_TX_KEYS, "sepolia.finalize"] as const;

const max = (xs: bigint[]) => (xs.length ? xs.reduce((a, b) => (a > b ? a : b)) : undefined);

/**
 * Price of a mint, computed before the 402 with no on-chain writes: margin + gas of every
 * step (largest measured in earlier jobs, else bootstrap) at current gas prices (+20% on
 * Sepolia, whose price moves; Hedera's comes from the fee schedule) + seller funding if the
 * seller's balance is short + HCS fees. Steps the job already paid for use its receipts.
 */
export async function quoteMint(ctx: MinterContext, job: MintJob): Promise<Quote> {
  const [prices, hederaGasPrice, sepoliaGasPrice, jobs, seller] = await Promise.all([
    currentPrices(ctx),
    ctx.hedera.pc.getGasPrice(),
    ctx.sepolia.pc.getGasPrice(),
    ctx.store.list(),
    getMirrorAccount(ctx.mirrorUrl, job.input.seller.accountId),
  ]);
  const measured = (key: string) =>
    max(jobs.flatMap((j) => (j.txs[key]?.status === "mined" && j.txs[key]!.gasUsed ? [BigInt(j.txs[key]!.gasUsed!)] : [])));
  const estimate = (key: string): CostItem => {
    const chain = key.split(".")[0] as "hedera" | "sepolia";
    const gas = measured(key) ?? GAS_BOOTSTRAP[key]!;
    const price = chain === "sepolia" ? (sepoliaGasPrice * 12n) / 10n : hederaGasPrice;
    const px = chain === "sepolia" ? prices.eth : prices.hbar;
    return { item: `${chain}.gas:${key}`, usd: toUsd(gas * price, 18, px.usd), measured: false };
  };

  const items: CostItem[] = QUOTED_KEYS.map((key) =>
    job.txs[key]?.status === "mined" ? { item: `${job.txs[key]!.chain}.gas:${key}`, usd: gasLine(job, key, prices).usd, measured: true } : estimate(key),
  );

  if (job.txs["hedera.fundSeller"]?.status === "mined") {
    items.push(
      { item: "hedera.gas:hedera.fundSeller", usd: gasLine(job, "hedera.fundSeller", prices).usd, measured: true },
      { item: "seller funding", usd: fundingLine(job, "hedera.fundSeller", prices).usd, measured: true },
    );
  } else if (!job.txs["hedera.transferAgent"]) {
    const need = SET_AGENT_WALLET_GAS * hederaGasPrice;
    const have = (seller?.balanceTinybar ?? 0n) * 10n ** 10n;
    if (have < need) {
      items.push(estimate("hedera.fundSeller"), { item: "seller funding", usd: toUsd(2n * need - have, 18, prices.hbar.usd), measured: false });
    }
  }

  const hcsFee = max(jobs.flatMap((j) => Object.values(j.hcs).flatMap((i) => (i.feeTinybar ? [BigInt(i.feeTinybar)] : [])))) ?? HCS_FEE_TINYBAR_BOOTSTRAP;
  items.push({ item: "hcs.fees", usd: toUsd(hcsFee * HCS_MESSAGES_PER_MINT, 8, prices.hbar.usd), measured: false });
  return buildQuote(ctx.marginUsd, items);
}
