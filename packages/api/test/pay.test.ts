/**
 * quote -> pay -> settle -> mint job. Uses the real @x402/hono middleware, the real x402
 * client and a real signed Hedera payment payload; only the facilitator is a fake that
 * counts verify/settle calls, and the mint job runner is a stub.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PrivateKey } from "@hiero-ledger/sdk";
import { x402Client } from "@x402/core/client";
import type { FacilitatorClient } from "@x402/core/http";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { buildQuote } from "@paidcheck/economy";
import { JobStore, MintInputError, type MintInput, type MintJob, type MinterContext } from "@paidcheck/minter";
import { createApp } from "../src/app.js";

const PAYER = "0.0.12345";
const input: MintInput = {
  label: "tst", seller: { accountId: PAYER, evm: "0x2FE40599728586D9044d5A7388c202e9D7A0905E" },
  agentContext: "x", endpoint: "https://x.example", consent: { expiresAt: "0", signature: "0x00" },
};

function fakeFacilitator(settleOk = true) {
  const calls = { verify: 0, settle: 0 };
  const f = {
    calls,
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: "0.0.7162784" } }],
      extensions: [], signers: {},
    }),
    verify: async () => { calls.verify++; return { isValid: true, payer: PAYER }; },
    settle: async () => {
      calls.settle++;
      return settleOk
        ? { success: true, transaction: "0.0.7162784@1796349660.000000001", network: "hedera:testnet", payer: PAYER }
        : { success: false, errorReason: "insufficient_funds", transaction: "", network: "hedera:testnet", payer: PAYER };
    },
  };
  return f as typeof f & FacilitatorClient;
}

async function setup(o: { settleOk?: boolean; check?: (c: MinterContext, j: MintJob) => Promise<void>; signer?: string } = {}) {
  const store = new JobStore(await mkdtemp(join(tmpdir(), "paidcheck-jobs-")));
  const ctx = {
    store, operatorAccountId: "0.0.10398276", usdcTokenId: "0.0.429274", mirrorUrl: "http://mirror.invalid",
    fixturePayers: new Set([PAYER]), parentName: "paidcheck.eth",
  } as unknown as MinterContext;
  const facilitator = fakeFacilitator(o.settleOk ?? true);
  const runs: string[] = [];
  const { app } = createApp(ctx, {
    facilitator,
    quoteFn: async () => buildQuote("0.50", [{ item: "gas", usd: "0.01", measured: false }]),
    checkFn: o.check ?? (async () => {}),
    runJobFn: async (_c, j) => { runs.push(`${j.id}:${j.status}`); return j; },
  });
  const client = x402Client.fromConfig({
    schemes: [{ network: "hedera:testnet", client: new ExactHederaScheme(createClientHederaSigner(o.signer ?? PAYER, PrivateKey.generateECDSA(), { network: "hedera:testnet" })) }],
  });
  const local = ((u: RequestInfo | URL, init?: RequestInit) => app.request(u instanceof URL ? u.href : u, init)) as typeof fetch;
  const pay = wrapFetchWithPayment(local, client);
  const quote = async () => {
    const res = await app.request("/mint/prepare", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { store, facilitator, app, pay, quote, runs };
}

const flush = () => new Promise((r) => setTimeout(r, 50));

describe("/mint quote and payment", () => {
  it("prepare is a free quote: no job runs, nothing paid", async () => {
    const t = await setup();
    const q = await t.quote();
    expect(q.status).toBe(200);
    expect(q.body.status).toBe("quoted");
    expect(q.body.quote.usd).toBe("0.51");
    await flush();
    expect(t.runs).toEqual([]);
    expect(t.facilitator.calls).toEqual({ verify: 0, settle: 0 });
  });

  it("pay settles immediately, marks the job paid and starts the mint job once", async () => {
    const t = await setup();
    const { body } = await t.quote();
    const res = await t.pay(`http://localhost/mint/${body.id}/pay`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("paid");
    expect(t.facilitator.calls).toEqual({ verify: 1, settle: 1 });
    const job = (await t.store.get(body.id))!;
    expect(job.payment).toMatchObject({ state: "settled", payer: PAYER, amountAtomic: "510000" });
    await flush();
    expect(t.runs).toEqual([`${body.id}:paid`]);

    // Paying again is refused before any verify: no double charge.
    const again = await t.pay(`http://localhost/mint/${body.id}/pay`, { method: "POST" });
    expect(again.status).toBe(409);
    expect(t.facilitator.calls).toEqual({ verify: 1, settle: 1 });
  });

  it("records the account that signed the transfer as payer, even if it is not the seller", async () => {
    const t = await setup({ signer: "0.0.777777" });
    const { body } = await t.quote();
    await t.pay(`http://localhost/mint/${body.id}/pay`, { method: "POST" });
    const job = (await t.store.get(body.id))!;
    expect(job.payment).toMatchObject({ state: "settled", payer: "0.0.777777" });
    expect(job.payment?.payerConfirmed).toBeUndefined();
  });

  it("a failed settlement leaves the job quoted and starts nothing", async () => {
    const t = await setup({ settleOk: false });
    const { body } = await t.quote();
    const res = await t.pay(`http://localhost/mint/${body.id}/pay`, { method: "POST" });
    expect(res.ok).toBe(false);
    const job = (await t.store.get(body.id))!;
    expect(job.status).toBe("quoted");
    expect(job.payment?.state).toBe("failed");
    await flush();
    expect(t.runs).toEqual([]);
  });

  it("refuses payment for an expired quote or a taken name before verify", async () => {
    let taken = false;
    const t = await setup({ check: async () => { if (taken) throw new MintInputError("tst.paidcheck.eth is already registered"); } });
    const { body } = await t.quote();
    const job = (await t.store.get(body.id))!;
    job.quote!.expiresAt = new Date(Date.now() - 1000).toISOString();
    await t.store.save(job);
    expect((await t.pay(`http://localhost/mint/${body.id}/pay`, { method: "POST" })).status).toBe(409);

    await t.quote();
    taken = true;
    expect((await t.pay(`http://localhost/mint/${body.id}/pay`, { method: "POST" })).status).toBe(409);
    expect(t.facilitator.calls.verify).toBe(0);
  });

  it("rejects a malformed quote request with 400", async () => {
    const t = await setup();
    const res = await t.app.request("/mint/prepare", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ label: "x" }) });
    expect(res.status).toBe(400);
  });

  it("rate-limits quotes", async () => {
    const t = await setup();
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await t.quote()).status);
    expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(statuses).toContain(429);
  });
});
