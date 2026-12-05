/**
 * Ledger and verdict messages written to HCS. Kept compact: an HCS message chunk is at most
 * 1024 bytes. Every message carries an idempotency key `k`, so a retry can first look the
 * key up on the mirror node instead of writing a second copy.
 */
/**
 * revenue: a settled payment. refund: money returned to a payer (subtract from revenue).
 * note: zero-amount annotation (e.g. costs of test artifacts that will never have revenue).
 */
export type LedgerType = "revenue" | "refund" | "cost" | "funding" | "seed" | "note";
/** fixture = payments from paidcheck's own test sellers, never counted as revenue. */
export type LedgerTag = "real" | "fixture" | "seed" | "operational";

export interface PriceRef {
  /** e.g. "chainlink:sepolia:ETH/USD@0x694A...", "hedera:mirror:exchangerate" */
  src: string;
  usd: string;
  at: string;
}

export interface LedgerEntry {
  v: 1;
  k: string;
  t: LedgerType;
  tag: LedgerTag;
  /** What the line is for, e.g. "mint", "sepolia.gas:deploy-resolver", "hcs.fee:verdict". */
  item: string;
  amt: string;
  unit: "ETH" | "HBAR" | "USDC" | "USD";
  usd: string;
  px?: PriceRef;
  job?: string;
  /** Transaction hash / Hedera transaction id backing the line. */
  ref?: string;
  /** Counterparty account: payer of a revenue line, recipient of a refund line. */
  from?: string;
}

export interface VerdictEntry {
  v: 1;
  k: string;
  t: "verdict";
  /** retired / active: fleet status (paidcheck:status), see watch. */
  verdict: "bound" | "unbound" | "retired" | "active";
  reason?: string;
  name: string;
  resolver: string;
  /** "eip155:296:<registry>#<agentId>" */
  agent: string;
  wallet: string;
  payTo: string;
  checks: Record<string, boolean>;
  blocks: { sepolia: string; hedera: string };
  job?: string;
}

/** One paid /check: what was checked, the outcomes and the blocks they were read at. */
export interface CheckEntry {
  v: 1;
  k: string;
  t: "check";
  tier: "bound" | "unbound" | "mismatch" | "not-read";
  /** erc8478 / hedera / ens outcomes. */
  o: [string, string, string];
  resource: string;
  network: string;
  payTo: string;
  /** "eip155:<chain>:<registry>#<agentId>", when an identity was named. */
  agent?: string;
  ens?: string;
  /** "<caip2>@<block>" for each chain read. */
  at: string[];
  /** Payment transaction of the check. */
  ref: string;
}

/**
 * One paid /probe: paidcheck bought from the seller itself and checked what happened after
 * the payment (P1 exact debit, P2 2xx in time, P3 no second debit on a retry with the same Idempotency-Key, P4 paid to the
 * checked payTo). Each result is pass, fail, or not-read (no data, never counted as pass).
 */
export interface ProbeEntry {
  v: 1;
  k: string;
  t: "probe";
  tier: CheckEntry["tier"];
  resource: string;
  payTo: string;
  amount: string;
  /** Asset of amount when not USDC: "0.0.0" = HBAR in tinybar. */
  asset?: string;
  /** Who ordered the probe when no buyer paid for it: "board" = paidcheck's own payee board. */
  for?: string;
  p: { P1: ProbeResult; P2: ProbeResult; P3: ProbeResult; P4: ProbeResult };
  /** Milliseconds from the paid request to the seller's answer. */
  ms?: number;
  /** paidcheck's purchase from the seller. */
  buy?: string;
  /** Payment transaction of the probe. */
  ref: string;
}
export type ProbeResult = "pass" | "fail" | "not-read" | "not-run";

export type HcsMessage = LedgerEntry | VerdictEntry | CheckEntry | ProbeEntry;

export function encodeMessage(m: HcsMessage): string {
  const s = JSON.stringify(m);
  if (Buffer.byteLength(s, "utf8") > 1024) throw new Error(`HCS message too large (${s.length} bytes): ${m.k}`);
  return s;
}

/** Fixed-point decimal string from an integer amount and its decimals, trailing zeros trimmed. */
export function formatUnits(value: bigint, decimals: number): string {
  const neg = value < 0n;
  const v = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  const frac = (v % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${v / base}${frac ? `.${frac}` : ""}`;
}

/** USD value of `amount` (with `decimals`) at `usdPerUnit` (decimal string), rounded up to 1e-6. */
export function toUsd(amount: bigint, decimals: number, usdPerUnit: string): string {
  const [i, f = ""] = usdPerUnit.split(".");
  const pxScale = f.length;
  const px = BigInt(`${i}${f}`);
  const num = amount * px * 1_000_000n;
  const den = 10n ** BigInt(decimals + pxScale);
  const micro = (num + den - 1n) / den;
  return formatUnits(micro, 6);
}
