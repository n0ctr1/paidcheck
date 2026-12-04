import type { Context, MiddlewareHandler } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";

/** Fixed-window, in-memory request limiter (one API process). */
export class RateLimiter {
  private readonly hits = new Map<string, { start: number; n: number }>();

  constructor(private readonly max: number, private readonly windowMs = 60_000) {}

  /** Seconds to wait, or 0 if the request is allowed. */
  take(key: string, now = Date.now()): number {
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (now - v.start >= this.windowMs) this.hits.delete(k);
    const h = this.hits.get(key);
    if (!h || now - h.start >= this.windowMs) {
      this.hits.set(key, { start: now, n: 1 });
      return 0;
    }
    if (h.n >= this.max) return Math.ceil((h.start + this.windowMs - now) / 1000);
    h.n++;
    return 0;
  }
}

export function clientIp(c: Context): string {
  const fwd = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  if (fwd) return fwd;
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown";
  }
}

export function rateLimit(limiter: RateLimiter, key: (c: Context) => string | Promise<string>): MiddlewareHandler {
  return async (c, next) => {
    const wait = limiter.take(await key(c));
    if (wait > 0) {
      c.header("Retry-After", String(wait));
      return c.json({ error: "too many requests" }, 429);
    }
    await next();
  };
}
