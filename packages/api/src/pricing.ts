/**
 * Prices of paidcheck's own paid routes in both Hedera assets x402 sellers there use: USDC
 * (token 0.0.429274, 6 decimals) and HBAR (asset "0.0.0", tinybar, 8 decimals). The price is
 * set in USD; the HBAR amount comes from the network's exchange rate on the mirror node
 * (GET /api/v1/network/exchangerate), which changes once an hour, so the amount in a 402 answer
 * still matches when the paid retry arrives.
 */
import { formatUnits, hbarUsd, toUsd, type PriceRef } from "@paidcheck/ledger";
import { HBAR_ASSET, type MinterContext } from "@paidcheck/minter";

const RATE_TTL_MS = 60_000;
let cached: { at: number; mirror: string; px: PriceRef } | undefined;

export async function hbarRate(ctx: Pick<MinterContext, "mirrorUrl">): Promise<PriceRef> {
  if (cached && cached.mirror === ctx.mirrorUrl && Date.now() - cached.at < RATE_TTL_MS) return cached.px;
  const px = await hbarUsd(ctx.mirrorUrl);
  cached = { at: Date.now(), mirror: ctx.mirrorUrl, px };
  return px;
}

/** Micro-USD (6 decimals) of one HBAR at `px`. */
const microUsd = (px: PriceRef) => {
  const [i, f = ""] = px.usd.split(".");
  return BigInt(i + f.padEnd(6, "0").slice(0, 6));
};

/** Tinybar worth `usdAtomic` micro-USD, rounded up (never under the USD price). */
export function tinybarFor(usdAtomic: bigint, px: PriceRef): bigint {
  const m = microUsd(px);
  if (m <= 0n) throw new Error("no HBAR rate");
  return (usdAtomic * 100_000_000n + m - 1n) / m;
}

/** Micro-USD worth `tinybar` at `px`, rounded up. */
export function usdAtomicOfTinybar(tinybar: bigint, px: PriceRef): bigint {
  return (tinybar * microUsd(px) + 99_999_999n) / 100_000_000n;
}

/** A ledger amount (native units and USD) for a payment of `atomic` in `asset`. */
export async function valueOf(ctx: Pick<MinterContext, "mirrorUrl">, asset: string, atomic: bigint) {
  if (asset === HBAR_ASSET) {
    const px = await hbarRate(ctx);
    return { amt: formatUnits(atomic, 8), unit: "HBAR" as const, usd: toUsd(atomic, 8, px.usd), px };
  }
  const amount = formatUnits(atomic, 6);
  return { amt: amount, unit: "USDC" as const, usd: amount };
}
