/**
 * Parsing an x402 v2 "payment required" answer: only the members ERC-8478 relies on
 * (resource.url and accepts[]), treated as untrusted data.
 */
import type { PaymentRequirement } from "@paidcheck/binding";
import { assertPublicHttps } from "./net.js";

export interface PaymentRequired {
  /** resource.url, or the URL the payer requested when the answer has none. */
  resourceUrl: string;
  accepts: PaymentRequirement[];
}

export class X402ParseError extends Error {}

export function parsePaymentRequired(body: unknown, requestedUrl?: string): PaymentRequired {
  const b = body as { x402Version?: unknown; resource?: { url?: unknown }; accepts?: unknown } | null;
  if (!b || typeof b !== "object") throw new X402ParseError("402 answer must be a JSON object");
  // A 402 that is not x402 at all (a hosting provider's billing page, a paywall) says nothing
  // about the seller's payee: name it as such instead of as an unsupported version.
  if (b.x402Version === undefined && !Array.isArray(b.accepts)) throw new X402ParseError("answered 402, but not with an x402 payment request (the service may be down)");
  if (b.x402Version !== 2) throw new X402ParseError(`x402Version ${String(b.x402Version)} is not supported (only 2)`);
  const resourceUrl = typeof b.resource?.url === "string" ? b.resource.url : requestedUrl;
  if (!resourceUrl) throw new X402ParseError("402 answer has no resource.url and no requested URL was given");
  if (!Array.isArray(b.accepts) || b.accepts.length === 0) throw new X402ParseError("402 answer has no accepts");
  const accepts = b.accepts.map((a, i) => {
    const r = a as Record<string, unknown>;
    for (const k of ["network", "asset", "payTo"] as const) {
      if (typeof r[k] !== "string" || !(r[k] as string).length) throw new X402ParseError(`accepts[${i}].${k} must be a non-empty string`);
    }
    return {
      scheme: typeof r.scheme === "string" ? r.scheme : undefined,
      network: r.network as string,
      asset: r.asset as string,
      amount: typeof r.amount === "string" ? r.amount : undefined,
      payTo: r.payTo as string,
      extra: r.extra && typeof r.extra === "object" ? (r.extra as PaymentRequirement["extra"]) : undefined,
    } satisfies PaymentRequirement;
  });
  return { resourceUrl, accepts };
}

/**
 * x402 v2 sends the requirements in the PAYMENT-REQUIRED header (base64 JSON); some servers
 * also put them in the body. Fetches `url` without paying and returns the parsed answer.
 */
export async function fetchPaymentRequired(url: string, timeoutMs = 8_000): Promise<PaymentRequired> {
  await assertPublicHttps(url);
  const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  if (res.status !== 402) throw new X402ParseError(`${url} answered ${res.status}, not 402`);
  const header = res.headers.get("payment-required");
  if (header) {
    try {
      return parsePaymentRequired(JSON.parse(Buffer.from(header, "base64").toString("utf8")), url);
    } catch (e) {
      if (e instanceof X402ParseError) throw e;
      throw new X402ParseError("PAYMENT-REQUIRED header is not base64 JSON");
    }
  }
  const text = await res.text();
  if (text.length > 64_000) throw new X402ParseError("402 body too large");
  return parsePaymentRequired(JSON.parse(text), url);
}
