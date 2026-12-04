/**
 * verify -> work -> settle: settlement must only happen after the mint succeeded.
 * Uses the real @x402/hono middleware, the real x402 client and a real signed Hedera
 * payment payload; only the facilitator is a fake that counts verify/settle calls.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { PrivateKey } from "@hiero-ledger/sdk";
import { x402Client } from "@x402/core/client";
import type { FacilitatorClient } from "@x402/core/http";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { JobStore, NotReadyError, type MintJob, type MinterContext } from "@paidcheck/minter";
import { createApp } from "../src/app.js";

const PAYER = "0.0.12345";

function fakeFacilitator() {
  const calls = { verify: 0, settle: 0 };
  const f = {
    calls,
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: "0.0.7162784" } }],
      extensions: [], signers: {},
    }),
    verify: async () => { calls.verify++; return { isValid: true, payer: PAYER }; },
    settle: async () => { calls.settle++; return { success: true, transaction: "0.0.7162784@1796349660.000000001", network: "hedera:testnet", payer: PAYER }; },
  };
  return f as typeof f & FacilitatorClient;
}

function fakeHcs() {
  const written: unknown[] = [];
  return {
    written,
    findByKey: async () => null,
    submit: async (_topic: string, m: unknown) => { written.push(m); return { topicId: "0.0.1", sequence: String(written.length), consensusAt: new Date().toISOString(), txId: "x", feeTinybar: 0n }; },
  };
}

async function setup(finalizeFn: (ctx: MinterContext, job: MintJob) => Promise<MintJob>) {
  const store = new JobStore(await mkdtemp(join(tmpdir(), "paidcheck-jobs-")));
  const hcs = fakeHcs();
  const ctx = {
    store, hcs, topics: { ledger: "0.0.1", verdicts: "0.0.2" }, operatorAccountId: "0.0.10398276",
    usdcTokenId: "0.0.429274", mirrorUrl: "http://mirror.invalid", fixturePayers: new Set([PAYER]),
    parentName: "paidcheck.eth", sepolia: { wallet: { chain: { id: 11155111 } } },
  } as unknown as MinterContext;
  const job = await store.create("t.paidcheck.eth", {
    label: "t", seller: { accountId: PAYER, evm: "0x2FE40599728586D9044d5A7388c202e9D7A0905E" },
    agentContext: "x", endpoint: "https://x.example", consent: { expiresAt: "0", signature: "0x" },
  });
  job.status = "prepared";
  job.quote = { usd: "0.51", usdcAtomic: "510000", marginUsd: "0.50", items: [], at: new Date().toISOString() };
  await store.save(job);
  const facilitator = fakeFacilitator();
  const app = createApp(ctx, { facilitator, finalizeFn, autoPrepare: false });
  const client = x402Client.fromConfig({
    schemes: [{ network: "hedera:testnet", client: new ExactHederaScheme(createClientHederaSigner(PAYER, PrivateKey.generateECDSA(), { network: "hedera:testnet" })) }],
  });
  const pay = wrapFetchWithPayment(((input: RequestInfo | URL, init?: RequestInit) => app.request(input as string, init)) as typeof fetch, client);
  return { store, job, facilitator, hcs, app, pay, url: `http://localhost/mint/${job.id}/finalize` };
}

describe("paid finalize", () => {
  let finalized = 0;
  beforeEach(() => { finalized = 0; });

  it("returns 402 with the job's quote in USDC to Hedera", async () => {
    const { app, job } = await setup(async (_c, j) => j);
    const res = await app.request(`/mint/${job.id}/finalize`, { method: "POST" });
    expect(res.status).toBe(402);
  });

  it("does not settle when the mint is not ready (409)", async () => {
    const t = await setup(async () => { throw new NotReadyError("binding incomplete: agentWalletIsSeller"); });
    const res = await t.pay(t.url, { method: "POST" });
    expect(res.status).toBe(409);
    expect(t.facilitator.calls.verify).toBe(1);
    expect(t.facilitator.calls.settle).toBe(0);
    expect((await t.store.get(t.job.id))!.payment?.state).toBe("failed");
    expect(t.hcs.written).toHaveLength(0);
  });

  it("does not settle when the mint throws (500)", async () => {
    const t = await setup(async () => { throw new Error("sepolia reverted"); });
    const res = await t.pay(t.url, { method: "POST" });
    expect(res.status).toBe(500);
    expect(t.facilitator.calls.settle).toBe(0);
  });

  it("settles once after a successful mint and writes a fixture revenue line", async () => {
    const t = await setup(async (ctx, j) => { finalized++; j.status = "finalized"; await ctx.store.save(j); return j; });
    const res = await t.pay(t.url, { method: "POST" });
    expect(res.status).toBe(200);
    expect(finalized).toBe(1);
    expect(t.facilitator.calls.settle).toBe(1);
    const job = (await t.store.get(t.job.id))!;
    expect(job.status).toBe("settled");
    expect(t.hcs.written).toEqual([expect.objectContaining({ t: "revenue", tag: "fixture", amt: "0.51", unit: "USDC", from: PAYER })]);

    // A second payment attempt is refused before any verify: no double charge.
    const again = await t.pay(t.url, { method: "POST" });
    expect(again.status).toBe(409);
    expect(t.facilitator.calls.verify).toBe(1);
    expect(t.facilitator.calls.settle).toBe(1);
  });
});
