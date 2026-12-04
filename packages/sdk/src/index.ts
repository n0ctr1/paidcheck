/**
 * Buyer-side guard: before an x402 client signs a payment, ask paidcheck whether the payTo
 * belongs to the seller's identity, and refuse to sign unless it does.
 *
 *   const client = x402Client.fromConfig({ schemes: [...] });
 *   withPaidcheck(client, { checkFetch });           // checkFetch pays /check ($0.001)
 *   const pay = wrapFetchWithPayment(fetch, client); // pays only bound payees
 *
 * The tier is recomputed here from the report's outcomes (tierOf), as ERC-8481 leaves policy
 * to the consumer: the report says what holds, the buyer decides. ERC-8478: a payer "MUST NOT
 * treat not-read as verified" and "MUST, if its own policy pays on another outcome, record
 * which outcome it paid on" (onDecision).
 */
import type { x402Client } from "@x402/core/client";
import { tierOf, type Outcomes, type Tier } from "@paidcheck/binding";

export const DEFAULT_API = "https://api.paidcheck.dev";

export interface PaidcheckReport {
  resource: string;
  payTo: string;
  network: string;
  tier: Tier;
  outcomes: Outcomes;
  checkedAt: string;
  hcsRef?: string | null;
  [k: string]: unknown;
}

export interface Decision {
  resource: string;
  payTo: string;
  network: string;
  tier: Tier;
  outcomes: Outcomes | null;
  pay: boolean;
  reason: string;
  hcsRef: string | null;
}

export interface PaidcheckOptions {
  /** fetch that can pay for /check (an x402-wrapped fetch with its own client). */
  checkFetch: typeof fetch;
  api?: string;
  /** What to do with an identity that does not vouch for the payee. Default: deny. */
  unbound?: "deny" | "allow";
  /** Reports older than this are not-read. Default 120 s. */
  maxAgeSeconds?: number;
  onDecision?: (d: Decision) => void;
}

export async function checkPayee(opts: PaidcheckOptions, resourceUrl: string, requirement: unknown): Promise<PaidcheckReport> {
  const api = (opts.api ?? DEFAULT_API).replace(/\/$/, "");
  const res = await opts.checkFetch(`${api}/check`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resourceUrl, requirement }),
  });
  if (!res.ok) throw new Error(`paidcheck /check answered ${res.status}`);
  const body = (await res.json()) as { reports?: PaidcheckReport[] };
  const report = body.reports?.[0];
  if (!report?.outcomes) throw new Error("paidcheck /check returned no report");
  return report;
}

/** The decision for one report: recomputed tier, freshness, buyer policy. */
export function decide(report: PaidcheckReport | null, opts: Pick<PaidcheckOptions, "unbound" | "maxAgeSeconds">, why = ""): Decision {
  const base = { resource: report?.resource ?? "", payTo: report?.payTo ?? "", network: report?.network ?? "", hcsRef: report?.hcsRef ?? null };
  if (!report) return { ...base, tier: "not-read", outcomes: null, pay: false, reason: why || "no report" };
  const fresh = Date.now() - Date.parse(report.checkedAt) <= (opts.maxAgeSeconds ?? 120) * 1000;
  const tier = tierOf(report.outcomes, fresh);
  const pay = tier === "bound" || (tier === "unbound" && opts.unbound === "allow");
  const reason = tier === "bound" ? "payee bound to the seller's identity"
    : tier === "mismatch" ? "payee contradicts the seller's identity"
    : tier === "not-read" ? (fresh ? "identity could not be read" : "report is stale")
    : opts.unbound === "allow" ? "no identity vouches for the payee; allowed by policy" : "no identity vouches for the payee";
  return { ...base, tier, outcomes: report.outcomes, pay, reason };
}

/** Only the payment for /check itself skips the guard; anything else on the same origin is checked. */
const isCheckCall = (url: string | undefined, api: string) => {
  if (!url) return false;
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`.replace(/\/$/, "") === `${api.replace(/\/$/, "")}/check`;
  } catch {
    return false;
  }
};

/** Registers the guard on an x402 client; only payments for paidcheck's /check are not checked. */
export function withPaidcheck<C extends x402Client>(client: C, opts: PaidcheckOptions): C {
  const api = opts.api ?? DEFAULT_API;
  client.onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements }) => {
    const resourceUrl = (paymentRequired as { resource?: { url?: string } }).resource?.url;
    if (isCheckCall(resourceUrl, api)) return;
    let report: PaidcheckReport | null = null;
    let why = "";
    try {
      if (!resourceUrl) throw new Error("402 answer has no resource.url");
      report = await checkPayee(opts, resourceUrl, selectedRequirements);
    } catch (e) {
      why = `check failed: ${e instanceof Error ? e.message : String(e)}`;
    }
    const d = decide(report, opts, why);
    opts.onDecision?.(d);
    if (!d.pay) return { abort: true, reason: `paidcheck: ${d.tier}: ${d.reason}` };
  });
  return client;
}
