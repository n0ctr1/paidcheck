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
 */
import { createHash } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { decodePaymentResponseHeader } from "@x402/core/http";

const TTL_MS = 24 * 3_600_000;
const MAX_ENTRIES = 5_000;
const MAX_KEY = 255;

interface Stored { fingerprint: string; status: number; headers: [string, string][]; body: ArrayBuffer; at: number }

export function idempotency(): MiddlewareHandler {
  const done = new Map<string, Stored>();
  const running = new Map<string, string>();
  return async (c, next) => {
    const key = c.req.header("Idempotency-Key");
    if (!key) return next();
    if (key.length > MAX_KEY) return c.json({ error: "Idempotency-Key too long" }, 400);
    const u = new URL(c.req.url);
    const body = c.req.method === "GET" || c.req.method === "HEAD" ? "" : await c.req.text();
    const fingerprint = createHash("sha256").update(`${c.req.method} ${u.pathname}${u.search}\n${body}`).digest("hex");
    const now = Date.now();
    const hit = done.get(key);
    if (hit && now - hit.at < TTL_MS) {
      if (hit.fingerprint !== fingerprint) return c.json({ error: "Idempotency-Key reused with another request" }, 422);
      const headers = new Headers(hit.headers);
      headers.set("Idempotent-Replayed", "true");
      return new Response(hit.body.slice(0), { status: hit.status, headers });
    }
    if (running.has(key)) return c.json({ error: "a request with this Idempotency-Key is still running" }, 409);
    running.set(key, fingerprint);
    try {
      await next();
      const h = c.res.headers.get("PAYMENT-RESPONSE") ?? c.res.headers.get("X-PAYMENT-RESPONSE");
      let paid = false;
      try { paid = !!h && decodePaymentResponseHeader(h).success; } catch { paid = false; }
      if (c.res.ok && paid) {
        const copy = c.res.clone();
        done.set(key, { fingerprint, status: copy.status, headers: [...copy.headers], body: await copy.arrayBuffer(), at: now });
        if (done.size > MAX_ENTRIES) {
          for (const [k, v] of done) if (now - v.at >= TTL_MS || done.size > MAX_ENTRIES) done.delete(k);
        }
      }
    } finally {
      running.delete(key);
    }
  };
}
