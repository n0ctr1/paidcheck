/**
 * /mint price = margin + measured gas.
 * - prepare costs are measured (receipts of the transactions already mined for the job);
 * - finalize costs are estimated just before quoting (eth_estimateGas of the exact finalize
 *   call at the current gas price, plus HCS fees);
 * all converted to USD with the price sources recorded on the ledger.
 * The quote is fixed when prepare completes and is what the 402 response asks for.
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

export function buildQuote(marginUsd: string, items: CostItem[], at = new Date()): Quote {
  const total = items.reduce((acc, it) => acc + usdToMicro(it.usd), usdToMicro(marginUsd));
  return { usd: microToUsd(total), usdcAtomic: total.toString(), marginUsd, items, at: at.toISOString() };
}
