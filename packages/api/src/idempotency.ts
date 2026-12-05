/**
 * Idempotency-Key for paid routes (draft-ietf-httpapi-idempotency-key-header): a client that
 * retries a paid request with the same key gets the first answer back, before any 402 is
 * issued, so a retry after a lost response is never charged twice.
 *
 * - The request is fingerprinted by part: method, path + query, body, and (when the request
 *   carries a payment) its network, asset and amount. The same key with another request is
 *   422 (draft section 2.7); the answer names the parts that differ and the transaction of the
 *   first payment, so a client can reconcile before it retries. The same key while the first
 *   is still running is 409.
 * - A replay carries Repr-Digest (RFC 9530) of the stored body next to the stored
 *   PAYMENT-RESPONSE, so the client can match the receipt to the answer it got the first time.
 * - Only paid, successful answers are stored (2xx with a successful PAYMENT-RESPONSE); the
 *   stored answer keeps that header, so the replay still shows which payment bought it.
 * - Kept in memory for TTL_MS: a restart forgets keys, and a retry after that pays again.
 *
 * The x402 payment-identifier extension is the same idea inside the payment: "clients provide
 * an idempotency key that resource servers can use for deduplication of payment requests"
 * (@x402/extensions/payment-identifier). Its `id` from the PAYMENT-SIGNATURE payload is a
 * second key here: a retry that carries the same id gets the first answer, and its payment is
 * not settled again.
 */
import { createHash } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { decodePaymentResponseHeader, decodePaymentSignatureHeader } from "@x402/core/http";
import { extractPaymentIdentifier } from "@x402/extensions/payment-identifier";

const TTL_MS = 24 * 3_600_000;
const MAX_ENTRIES = 5_000;
const MAX_KEY = 255;

/** The payment-identifier id of the signed payment, if the client sent one in a valid form. */
function decodePayment(header: string | undefined): { id: string | null; terms: string | null } {
  if (!header) return { id: null, terms: null };
  try {
    const p = decodePaymentSignatureHeader(header);
    const a = p.accepted as { network?: string; asset?: string; amount?: string } | undefined;
    return { id: extractPaymentIdentifier(p, true), terms: a ? `${a.network} ${a.asset} ${a.amount}` : null };
  } catch {
    return { id: null, terms: null };
  }
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

type Parts = { method: string; url: string; body: string; payment: string | null };
interface Stored { parts: Parts; status: number; headers: [string, string][]; body: ArrayBuffer; at: number; transaction: string | null }

/** The parts of two requests that differ; a payment is compared only when both carry one. */
function differing(a: Parts, b: Parts): string[] {
  const out = (["method", "url", "body"] as const).filter((k) => a[k] !== b[k]) as string[];
  if (a.payment && b.payment && a.payment !== b.payment) out.push("payment (network, asset, amount)");
  return out;
}

export function idempotency(): MiddlewareHandler {
  const done = new Map<string, Stored>();
  const running = new Map<string, string>();
  return async (c, next) => {
    const header = c.req.header("Idempotency-Key");
    if (header && header.length > MAX_KEY) return c.json({ error: "Idempotency-Key too long" }, 400);
    const pay = decodePayment(c.req.header("PAYMENT-SIGNATURE") ?? c.req.header("X-PAYMENT"));
    const pid = pay.id;
    const keys = [...(header ? [`key:${header}`] : []), ...(pid ? [`pid:${pid}`] : [])];
    if (!keys.length) return next();
    const u = new URL(c.req.url);
    const body = c.req.method === "GET" || c.req.method === "HEAD" ? "" : await c.req.text();
    const parts: Parts = { method: c.req.method, url: sha(`${u.pathname}${u.search}`), body: sha(body), payment: pay.terms ? sha(pay.terms) : null };
    const now = Date.now();
    const hit = keys.map((k) => done.get(k)).find((h) => h && now - h.at < TTL_MS);
    if (hit) {
      const diff = differing(hit.parts, parts);
      if (diff.length) {
        return c.json({
          error: "idempotency key reused with another request",
          differs: diff,
          original: { transaction: hit.transaction, at: new Date(hit.at).toISOString() },
        }, 422);
      }
      const headers = new Headers(hit.headers);
      headers.set("Idempotent-Replayed", "true");
      headers.set("Repr-Digest", `sha-256=:${createHash("sha256").update(Buffer.from(hit.body)).digest("base64")}:`);
      return new Response(hit.body.slice(0), { status: hit.status, headers });
    }
    if (keys.some((k) => running.has(k))) return c.json({ error: "a request with this idempotency key is still running" }, 409);
    for (const k of keys) running.set(k, parts.body);
    try {
      await next();
      const h = c.res.headers.get("PAYMENT-RESPONSE") ?? c.res.headers.get("X-PAYMENT-RESPONSE");
      let settled: { success: boolean; transaction?: string } | null = null;
      try { settled = h ? decodePaymentResponseHeader(h) : null; } catch { settled = null; }
      if (c.res.ok && settled?.success) {
        const copy = c.res.clone();
        const stored = { parts, transaction: settled.transaction ?? null, status: copy.status, headers: [...copy.headers], body: await copy.arrayBuffer(), at: now };
        for (const k of keys) done.set(k, stored);
        if (done.size > MAX_ENTRIES) {
          for (const [k, v] of done) if (now - v.at >= TTL_MS || done.size > MAX_ENTRIES) done.delete(k);
        }
      }
    } finally {
      for (const k of keys) running.delete(k);
    }
  };
}
