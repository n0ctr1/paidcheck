/**
 * /mint price = margin + gas, fixed before the 402 and before any on-chain write.
 * Each step is priced from what it cost before (largest gas measured in earlier jobs, or a
 * bootstrap measured in the M2 live runs) or from eth_estimateGas where the call can be
 * simulated without prior writes; at the current gas price, converted to USD with the price
 * sources recorded on the ledger. Steps a job already paid for (legacy jobs) use their
 * own receipts.
 */
export interface CostItem {
  item: string;
  usd: string;
  measured: boolean;
}

export interface Quote {
  usd: string;
  /** USDC atomic units (6 decimals), rounded up. */
  usdcAtomic: string;
  marginUsd: string;
  items: CostItem[];
  at: string;
  /** The quote cannot be paid after this time; request a new one. */
  expiresAt: string;
}

const MICRO = 1_000_000n;

export function usdToMicro(usd: string): bigint {
  const [i, f = ""] = usd.split(".");
  if (!/^\d+$/.test(i!) || !/^\d*$/.test(f)) throw new Error(`bad usd amount ${usd}`);
  const frac = (f + "000000").slice(0, 6);
  const rest = f.slice(6);
  const roundUp = /[1-9]/.test(rest) ? 1n : 0n;
  return BigInt(i!) * MICRO + BigInt(frac) + roundUp;
}

export function microToUsd(micro: bigint): string {
  const frac = (micro % MICRO).toString().padStart(6, "0").replace(/0+$/, "");
  return `${micro / MICRO}${frac ? `.${frac}` : ""}`;
}

export const QUOTE_TTL_SECONDS = 600;

export function buildQuote(marginUsd: string, items: CostItem[], at = new Date(), ttlSeconds = QUOTE_TTL_SECONDS): Quote {
  const total = items.reduce((acc, it) => acc + usdToMicro(it.usd), usdToMicro(marginUsd));
  return {
    usd: microToUsd(total), usdcAtomic: total.toString(), marginUsd, items, at: at.toISOString(),
    expiresAt: new Date(at.getTime() + ttlSeconds * 1000).toISOString(),
  };
}
