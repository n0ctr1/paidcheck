/**
 * Idempotency-Key for paid routes (draft-ietf-httpapi-idempotency-key-header): a client that
 * retries a paid request with the same key gets the first answer back, before any 402 is
 * issued, so a retry after a lost response is never charged twice.
 *
 * - The fingerprint is method + path + query + body: the same key with another request is
 *   422 (draft section 2.7), the same key while the first is still running is 409.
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
function paymentId(header: string | undefined): string | null {
  if (!header) return null;
  try { return extractPaymentIdentifier(decodePaymentSignatureHeader(header), true); } catch { return null; }
}

interface Stored { fingerprint: string; status: number; headers: [string, string][]; body: ArrayBuffer; at: number }

export function idempotency(): MiddlewareHandler {
  const done = new Map<string, Stored>();
  const running = new Map<string, string>();
  return async (c, next) => {
    const header = c.req.header("Idempotency-Key");
    if (header && header.length > MAX_KEY) return c.json({ error: "Idempotency-Key too long" }, 400);
    const pid = paymentId(c.req.header("PAYMENT-SIGNATURE") ?? c.req.header("X-PAYMENT"));
    const keys = [...(header ? [`key:${header}`] : []), ...(pid ? [`pid:${pid}`] : [])];
    if (!keys.length) return next();
    const u = new URL(c.req.url);
    const body = c.req.method === "GET" || c.req.method === "HEAD" ? "" : await c.req.text();
    const fingerprint = createHash("sha256").update(`${c.req.method} ${u.pathname}${u.search}\n${body}`).digest("hex");
    const now = Date.now();
    const hit = keys.map((k) => done.get(k)).find((h) => h && now - h.at < TTL_MS);
    if (hit) {
      if (hit.fingerprint !== fingerprint) return c.json({ error: "idempotency key reused with another request" }, 422);
      const headers = new Headers(hit.headers);
      headers.set("Idempotent-Replayed", "true");
      return new Response(hit.body.slice(0), { status: hit.status, headers });
    }
    if (keys.some((k) => running.has(k))) return c.json({ error: "a request with this idempotency key is still running" }, 409);
    for (const k of keys) running.set(k, fingerprint);
    try {
      await next();
      const h = c.res.headers.get("PAYMENT-RESPONSE") ?? c.res.headers.get("X-PAYMENT-RESPONSE");
      let paid = false;
      try { paid = !!h && decodePaymentResponseHeader(h).success; } catch { paid = false; }
      if (c.res.ok && paid) {
        const copy = c.res.clone();
        const stored = { fingerprint, status: copy.status, headers: [...copy.headers], body: await copy.arrayBuffer(), at: now };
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
