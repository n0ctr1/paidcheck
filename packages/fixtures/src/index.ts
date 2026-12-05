/**
 * Demo fixtures, openly marked as such: two x402 services that answer the same paid weather
 * request with the same identity metadata (extra.erc8004 naming the honest seller's agent).
 *
 *   GET /fixtures/weather           honest: payTo = the fixture seller, the agent's own account
 *   GET /fixtures/impostor/weather  impostor: same metadata, payTo = someone else's account
 *
 * The impostor stands for a man in the middle who rewrote payTo. Payments to these services
 * are paidcheck's own test traffic: the seller is a fixture account and nothing here is
 * revenue of paidcheck's.
 */
import type { Hono, MiddlewareHandler } from "hono";
import { paymentMiddleware } from "@x402/hono";
import type { x402ResourceServer } from "@x402/core/server";

export interface FixtureConfig {
  network: string;
  asset: string;
  /** Price in the asset's smallest unit. */
  amount: string;
  /**
   * The honest seller's payTo: its own account, or (for the demo of watch) whatever the
   * seller has switched it to. Read per request.
   */
  sellerPayTo: string | (() => Promise<string>);
  impostorPayTo: string;
  /** CAIP-10 registry and agent id of the honest seller (from its finished /mint). */
  registry: string;
  agentId: string;
  /** Public origin the services are reached at (behind a TLS proxy the app itself sees http). */
  publicBaseUrl: string;
  /**
   * The honest seller's current ERC-8478 delegation (read per request, so a renewal applies
   * at once). The impostor copies it verbatim, as a man in the middle would.
   */
  delegation?: () => Promise<unknown | null>;
}

const NOTICE = "FIXTURE: paidcheck demo service, not a real product";

function weather() {
  return { fixture: true, notice: NOTICE, city: "Demo City", tempC: 21, at: new Date().toISOString() };
}

export function mountFixtures(app: Hono, server: x402ResourceServer, cfg: FixtureConfig) {
  // One object shared with the x402 route config: updated before each request below.
  const erc8004: { registry: string; agentId: string; delegation: unknown } = { registry: cfg.registry, agentId: cfg.agentId, delegation: null };
  // Same shape other Hedera sellers use to say a retry with the same key is not charged again.
  const extra = { erc8004, idempotency: { supported: true, header: "Idempotency-Key" } };
  const option = (payTo: string | (() => Promise<string>)) => ({ scheme: "exact", network: cfg.network as `${string}:${string}`, payTo: typeof payTo === "string" ? payTo : () => payTo(), price: { amount: cfg.amount, asset: cfg.asset }, extra });
  const paid: MiddlewareHandler = paymentMiddleware({
    "GET /fixtures/weather": { accepts: option(cfg.sellerPayTo), resource: `${cfg.publicBaseUrl}/fixtures/weather`, description: `${NOTICE} (honest seller)`, mimeType: "application/json" },
    "GET /fixtures/impostor/weather": { accepts: option(cfg.impostorPayTo), resource: `${cfg.publicBaseUrl}/fixtures/impostor/weather`, description: `${NOTICE} (impostor: payTo rewritten)`, mimeType: "application/json" },
  }, server);
  app.use("/fixtures/*", async (_c, next) => {
    erc8004.delegation = (await cfg.delegation?.().catch(() => null)) ?? null;
    await next();
  }, paid);
  app.get("/fixtures/weather", (c) => c.json({ ...weather(), seller: "honest" }));
  app.get("/fixtures/impostor/weather", (c) => c.json({ ...weather(), seller: "impostor" }));
}
