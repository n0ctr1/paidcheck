/**
 * The guard on a real x402 client paying a real @x402/hono seller (fake facilitator):
 * bound -> the payment is signed; mismatch, stale or failed check -> nothing is signed.
 */
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { PrivateKey } from "@hiero-ledger/sdk";
import { x402Client } from "@x402/core/client";
import { x402ResourceServer } from "@x402/core/server";
import type { FacilitatorClient } from "@x402/core/http";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme as ClientScheme } from "@x402/hedera/exact/client";
import { ExactHederaScheme as ServerScheme } from "@x402/hedera/exact/server";
import { paymentMiddleware } from "@x402/hono";
import { withPaidcheck, type Decision, type PaidcheckReport } from "../src/index.js";

function seller() {
  const calls = { verify: 0, settle: 0 };
  const facilitator = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: "0.0.7162784" } }], extensions: [], signers: {} }),
    verify: async () => { calls.verify++; return { isValid: true, payer: "0.0.9" }; },
    settle: async () => { calls.settle++; return { success: true, transaction: "0.0.7162784@1.1", network: "hedera:testnet", payer: "0.0.9" }; },
  } as unknown as FacilitatorClient;
  const app = new Hono();
  app.use("/weather", paymentMiddleware({
    "GET /weather": { accepts: { scheme: "exact", network: "hedera:testnet", payTo: "0.0.11721904", price: { amount: "1000", asset: "0.0.429274" } } },
  }, new x402ResourceServer(facilitator).register("hedera:testnet", new ServerScheme())));
  app.get("/weather", (c) => c.json({ temp: 21 }));
  const local = ((u: RequestInfo | URL, init?: RequestInit) => app.request(u instanceof URL ? u.href : u, init)) as typeof fetch;
  return { local, calls };
}

function report(over: Partial<PaidcheckReport> = {}): PaidcheckReport {
  return {
    resource: "http://localhost/weather", payTo: "0.0.11721904", network: "hedera:testnet", tier: "bound",
    outcomes: { erc8478: "verified-delegation", hedera: "verified-alias", ens: "ens-verified" },
    checkedAt: new Date().toISOString(), hcsRef: "0.0.2/1", ...over,
  };
}

function buyer(r: PaidcheckReport | Error, unbound?: "allow", api?: string) {
  const s = seller();
  const decisions: Decision[] = [];
  const checked: unknown[] = [];
  const checkFetch = (async (_u: string, init?: RequestInit) => {
    checked.push(JSON.parse(String(init?.body)));
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify({ reports: [r] }), { status: 200 });
  }) as typeof fetch;
  const client = x402Client.fromConfig({
    schemes: [{ network: "hedera:testnet", client: new ClientScheme(createClientHederaSigner("0.0.9", PrivateKey.generateECDSA(), { network: "hedera:testnet" })) }],
  });
  withPaidcheck(client, { checkFetch, unbound, api, onDecision: (d) => decisions.push(d) });
  return { pay: wrapFetchWithPayment(s.local, client), calls: s.calls, decisions, checked };
}

describe("withPaidcheck", () => {
  it("bound: asks /check with the selected requirement, then pays", async () => {
    const b = buyer(report());
    const res = await b.pay("http://localhost/weather");
    expect(res.status).toBe(200);
    expect(b.calls.settle).toBe(1);
    expect(b.checked[0]).toMatchObject({ resourceUrl: "http://localhost/weather", requirement: { payTo: "0.0.11721904", network: "hedera:testnet" } });
    expect(b.decisions[0]).toMatchObject({ tier: "bound", pay: true, hcsRef: "0.0.2/1" });
  });

  it("mismatch: nothing is signed", async () => {
    const b = buyer(report({ outcomes: { erc8478: "mismatch", hedera: "alias-mismatch", ens: "ens-mismatch" } }));
    await expect(b.pay("http://localhost/weather")).rejects.toThrow(/paidcheck: mismatch/);
    expect(b.calls.verify).toBe(0);
  });

  it("the tier is recomputed: a report claiming bound with mismatching outcomes is refused", async () => {
    const b = buyer(report({ tier: "bound", outcomes: { erc8478: "invalid-delegation", hedera: "not-hedera", ens: "ens-verified" } }));
    await expect(b.pay("http://localhost/weather")).rejects.toThrow(/mismatch/);
  });

  it("a stale report or a failed check is not-read", async () => {
    const stale = buyer(report({ checkedAt: new Date(Date.now() - 600_000).toISOString() }));
    await expect(stale.pay("http://localhost/weather")).rejects.toThrow(/not-read: report is stale/);
    const down = buyer(new Error("network down"));
    await expect(down.pay("http://localhost/weather")).rejects.toThrow(/not-read/);
    expect(down.calls.verify).toBe(0);
  });

  it("a seller on paidcheck's own origin is still checked; only /check itself is skipped", async () => {
    const b = buyer(report({ outcomes: { erc8478: "invalid-delegation", hedera: "alias-mismatch", ens: "ens-mismatch" } }), undefined, "http://localhost");
    await expect(b.pay("http://localhost/weather")).rejects.toThrow(/mismatch/);
    expect(b.checked).toHaveLength(1);
  });

  it("unbound follows the buyer's policy and is recorded", async () => {
    const r = report({ outcomes: { erc8478: "no-identity", hedera: "not-hedera", ens: "ens-unlinked" } });
    await expect(buyer(r).pay("http://localhost/weather")).rejects.toThrow(/unbound/);
    const allow = buyer(r, "allow");
    expect((await allow.pay("http://localhost/weather")).status).toBe(200);
    expect(allow.decisions[0]).toMatchObject({ tier: "unbound", pay: true });
  });
});
