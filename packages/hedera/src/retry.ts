/** Retries `fn` with exponential backoff and jitter. Used for Hashio and the mirror node, both rate-limited. */
export async function withRetry<T>(
  fn: () => Promise<T>,
  { retries = 6, baseMs = 500, maxMs = 15_000, what = "request" } = {},
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= retries || !isTransient(e)) throw e;
      const delay = Math.min(maxMs, baseMs * 2 ** attempt) * (0.75 + Math.random() * 0.5);
      console.warn(`  retry ${attempt + 1}/${retries} ${what} in ${Math.round(delay)}ms: ${short(e)}`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/** Network errors, HTTP 429/5xx and relay throttling are transient; reverts are not. */
export function isTransient(e: unknown): boolean {
  const s = short(e).toLowerCase();
  if (/revert|execution reverted|invalid signature|insufficient/.test(s)) return false;
  return /429|rate|limit|timeout|timed out|503|502|504|500|econnreset|fetch failed|socket|network|busy/.test(s);
}

function short(e: unknown): string {
  return e instanceof Error ? (e.message.split("\n")[0] ?? e.message) : String(e);
}
