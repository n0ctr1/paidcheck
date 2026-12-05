/**
 * POST /check behind the real @x402/hono middleware and a real signed Hedera payment; the
 * facilitator, HCS and chain readers are fakes. No registry chain is configured, so every
 * report is not-read / no-identity: this tests the payment and bookkeeping path, not the rules.
 */
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { PrivateKey } from "@hiero-ledger/sdk";
import { x402Client } from "@x402/core/client";
import type { FacilitatorClient } from "@x402/core/http";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { JobStore, type MinterContext } from "@paidcheck/minter";
import { createApp } from "../src/app.js";

const PAYER = "0.0.12345";

// The network exchange rate on the mirror node: 4.3 US cents per HBAR.
beforeAll(() => {
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input instanceof Request ? input.url : input).startsWith("http://mirror.invalid/api/v1/network/exchangerate")) {
      return Response.json({ current_rate: { cent_equivalent: 129, hbar_equivalent: 30, expiration_time: 0 }, timestamp: "1796349600.000000000" });
    }
    return real(input, init);
  });
});

async function setup(asset?: string) {
  const calls = { verify: 0, settle: 0 };
  const facilitator = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: "0.0.7162784" } }], extensions: [], signers: {} }),
    verify: async () => { calls.verify++; return { isValid: true, payer: PAYER }; },
    settle: async () => { calls.settle++; return { success: true, transaction: "0.0.7162784@1796349660.000000001", network: "hedera:testnet", payer: PAYER }; },
  } as unknown as FacilitatorClient;
  const written: { t: string; k: string; unit?: string; amt?: string; usd?: string }[] = [];
  const hcs = {
    findByKey: async () => null,
    submit: async (_t: string, m: { t: string; k: string }) => {
      written.push(m);
      return { topicId: "0.0.2", sequence: String(written.length), consensusAt: new Date().toISOString(), txId: "x", feeTinybar: 0n };
    },
  };
  const ctx = {
    store: new JobStore(await mkdtemp(join(tmpdir(), "pc-jobs-"))), operatorAccountId: "0.0.10398276", usdcTokenId: "0.0.429274",
    mirrorUrl: "http://mirror.invalid", fixturePayers: new Set<string>(), parentName: "paidcheck.eth", hcs,
    topics: { ledger: "0.0.1", verdicts: "0.0.2" },
    payout: { incoming: async () => ({ payer: PAYER, amountAtomic: 1000n }) },
  } as unknown as MinterContext;
  const checksDir = await mkdtemp(join(tmpdir(), "pc-checks-"));
  const { app } = createApp(ctx, {
    facilitator, checksDir,
    checkCtx: { registryChains: [], sepolia: undefined as never, hederaMirrorUrl: "http://mirror.invalid" },
  });
  const client = x402Client.fromConfig({
    schemes: [{ network: "hedera:testnet", client: new ExactHederaScheme(createClientHederaSigner(PAYER, PrivateKey.generateECDSA(), { network: "hedera:testnet" })) }],
    spendControls: false,
    ...(asset ? { paymentRequirementsSelector: (_v: number, reqs: { asset: string }[]) => reqs.find((r) => r.asset === asset)! } : {}),
  } as never);
  const local = ((u: RequestInfo | URL, init?: RequestInit) => app.request(u instanceof URL ? u.href : u, init)) as typeof fetch;
  return { app, pay: wrapFetchWithPayment(local, client), calls, written, checksDir };
}

const body = {
  resourceUrl: "https://seller.example/api",
  requirement: {
    scheme: "exact", network: "hedera:testnet", asset: "0.0.429274", amount: "1000", payTo: "0x00000000000000000000000000000000000000bb",
    extra: { erc8004: { registry: "eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e", agentId: "1", delegation: null } },
  },
};
const post = (b: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
/** Revenue is booked after the answer is sent; waits for it instead of a fixed delay (slow CI runners). */
const flush = (written?: { t: string }[]) => vi.waitFor(() => { if (written && !written.some((m) => m.t === "revenue")) throw new Error("no revenue line yet"); }, { timeout: 3000 });

describe("/check", () => {
  it("asks for $0.005 in USDC to the operator before any work", async () => {
    const t = await setup();
    const res = await t.app.request("/check", post(body));
    expect(res.status).toBe(402);
    const req = JSON.parse(Buffer.from(res.headers.get("payment-required")!, "base64").toString("utf8"));
    expect(req.accepts[0]).toMatchObject({ network: "hedera:testnet", asset: "0.0.429274", amount: "5000", payTo: "0.0.10398276" });
    // The same $0.005 in HBAR at the network rate, rounded up: 5000 * 1e8 / 43000 tinybar.
    expect(req.accepts[1]).toMatchObject({ network: "hedera:testnet", asset: "0.0.0", amount: "11627907", payTo: "0.0.10398276" });
    expect(t.calls).toEqual({ verify: 0, settle: 0 });
  });

  it("paid: report per requirement, verdict on HCS with hcsRef, revenue line after the mirror node", async () => {
    const t = await setup();
    const res = await t.pay("http://localhost/check", post(body));
    expect(res.status).toBe(200);
    const out = (await res.json()) as { reports: { tier: string; outcomes: { erc8478: string }; hcsRef: string }[] };
    expect(out.reports).toHaveLength(1);
    expect(out.reports[0]).toMatchObject({ tier: "not-read", outcomes: { erc8478: "not-read" }, hcsRef: "0.0.2/1" });
    await flush(t.written);
    expect(t.written.map((m) => m.t)).toEqual(["check", "revenue"]);
    expect(t.calls).toEqual({ verify: 1, settle: 1 });
    expect(await readdir(t.checksDir)).toHaveLength(1);
  });

  it("paid in HBAR: the revenue line is in HBAR, valued at the network rate", async () => {
    const t = await setup("0.0.0");
    const res = await t.pay("http://localhost/check", post(body));
    expect(res.status).toBe(200);
    await flush(t.written);
    const rev = t.written.find((m) => m.t === "revenue")!;
    expect(rev).toMatchObject({ unit: "HBAR" });
    expect(Number(rev.usd)).toBeGreaterThan(0);
  });

  it("a malformed body is refused without settling the payment", async () => {
    const t = await setup();
    const res = await t.pay("http://localhost/check", post({ nonsense: true }));
    expect(res.status).toBe(400);
    expect(t.calls.settle).toBe(0);
    expect(t.written).toHaveLength(0);
  });
});
