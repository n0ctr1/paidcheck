/**
 * Terminal failure after payment -> full refund, exactly once, then the job is refunded.
 * Real job runner, refund step and store; fake chain steps, payout and HCS.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AccountId, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import {
  JobStore,
  TerminalError,
  defaultSteps,
  payerFromSignedTransfer,
  recordRevenue,
  refundPayment,
  refundLine,
  runJob,
  writeLines,
  type JobSteps,
  type MintJob,
  type MinterContext,
  type Payout,
} from "../src/index.js";

const PAYER = "0.0.11721904";

function fakePayout(payer = PAYER) {
  const state = { built: 0, submits: [] as string[], onChain: new Set<string>(), outcomeCalls: 0, visible: true };
  const p: Payout = {
    build: async (to, amount) => {
      state.built++;
      return { txId: `0.0.10398276@170000000${state.built}.000000000`, bytes: `${to}:${amount}:${state.built}` };
    },
    submit: async (bytes) => {
      state.submits.push(bytes);
      state.onChain.add(`0.0.10398276@170000000${bytes.split(":")[2]}.000000000`);
    },
    outcome: async (txId) => {
      state.outcomeCalls++;
      return state.onChain.has(txId) ? "settled" : "unknown";
    },
    incoming: async () => (state.visible ? { payer, amountAtomic: 556304n } : null),
  };
  return { p, state };
}

function fakeHcs() {
  const written: { k: string; t: string; amt?: string; tag?: string; from?: string }[] = [];
  return {
    written,
    findByKey: async (_t: string, k: string) => {
      const i = written.findIndex((m) => m.k === k);
      return i < 0 ? null : { sequence: String(i + 1), consensusAt: new Date().toISOString(), message: written[i] };
    },
    submit: async (_t: string, m: { k: string; t: string }) => {
      written.push(m);
      return { topicId: "0.0.1", sequence: String(written.length), consensusAt: new Date().toISOString(), txId: "x", feeTinybar: 0n };
    },
  };
}

async function setup(forceFail?: string, payer = PAYER) {
  const store = new JobStore(await mkdtemp(join(tmpdir(), "paidcheck-run-")));
  const hcs = fakeHcs();
  const payout = fakePayout(payer);
  const ctx = {
    store, hcs, payout: payout.p, topics: { ledger: "0.0.1", verdicts: "0.0.2" }, fixturePayers: new Set([PAYER]),
    retryBaseMs: 1, walletDeadlineSeconds: 60, forceFail,
  } as unknown as MinterContext;
  const job = await store.create("t.paidcheck.eth", {
    label: "t", seller: { accountId: PAYER, evm: "0x2FE40599728586D9044d5A7388c202e9D7A0905E" },
    agentContext: "x", endpoint: "https://x.example", consent: { expiresAt: "0", signature: "0x" },
  });
  job.status = "paid";
  job.payment = { state: "settled", txId: "0.0.7162784@1.1", payer: PAYER, amountAtomic: "556304", at: new Date().toISOString() };
  await store.save(job);
  const calls: string[] = [];
  const steps: JobSteps = {
    revenue: async (c, j) => {
      calls.push("revenue");
      await writeLines(c, j, [{ v: 1, k: `${j.id}:revenue`, t: "revenue", tag: "fixture", item: "mint", amt: "0.556304", unit: "USDC", usd: "0.556304", from: PAYER }]);
    },
    mint: async () => { calls.push("mint"); },
    awaitWallet: async () => { calls.push("awaitWallet"); return "set"; },
    finalize: async () => { calls.push("finalize"); },
    refund: async (c, j) => {
      calls.push("refund");
      await refundPayment(c, j, { tries: 2, delayMs: 1 });
      await writeLines(c, j, [refundLine(c, j)]);
    },
  };
  return { ctx, store, job, hcs, payout, steps, calls };
}

describe("payer of a mint payment", () => {
  const OTHER = "0.0.5555555";

  it("is the account the signed transfer debits, not the seller", () => {
    const tx = new TransferTransaction()
      .addTokenTransfer("0.0.429274", OTHER, -556304)
      .addTokenTransfer("0.0.429274", "0.0.10398276", 556304)
      .setTransactionId(TransactionId.generate("0.0.7162784"))
      .setNodeAccountIds([AccountId.fromString("0.0.3")])
      .freeze();
    expect(payerFromSignedTransfer(Buffer.from(tx.toBytes()).toString("base64"), "0.0.429274")).toBe(OTHER);
    expect(payerFromSignedTransfer("bm90IGEgdHg=", "0.0.429274")).toBeNull();
  });

  it("revenue and refund follow the payer the mirror node shows, and its tag", async () => {
    const t = await setup("mint", OTHER);
    const job = await runJob(t.ctx, t.job, { ...t.steps, revenue: recordRevenue });
    expect(job.payment).toMatchObject({ payer: OTHER, payerConfirmed: true });
    expect(job.status).toBe("refunded");
    expect(t.payout.state.submits).toEqual([`${OTHER}:556304:1`]);
    expect(t.hcs.written.map((m) => [m.t, m.tag, m.from])).toEqual([["revenue", "real", OTHER], ["refund", "real", OTHER]]);
  });

  it("nothing is written or refunded while the payment is not on the mirror node", async () => {
    const t = await setup("mint", OTHER);
    t.payout.state.visible = false;
    await expect(runJob(t.ctx, t.job, { ...t.steps, revenue: recordRevenue })).rejects.toThrow(/not visible/);
    expect(t.job.status).toBe("paid");
    expect(t.hcs.written).toHaveLength(0);
    expect(t.payout.state.built).toBe(0);

    // Once the mirror node shows it, the next run proceeds with the confirmed payer.
    t.payout.state.visible = true;
    const job = await runJob(t.ctx, t.job, { ...t.steps, revenue: recordRevenue });
    expect(job.status).toBe("refunded");
    expect(job.refund).toMatchObject({ to: OTHER });
  });
});

describe("mint job after payment", () => {
  it("happy path: revenue, mint, wallet, finalize, no refund", async () => {
    const t = await setup();
    const job = await runJob(t.ctx, t.job, t.steps);
    expect(job.status).toBe("done");
    expect(t.calls).toEqual(["revenue", "mint", "awaitWallet", "finalize"]);
    expect(t.payout.state.built).toBe(0);
  });

  it("forced terminal failure: full refund to the payer, refund line, status refunded", async () => {
    const t = await setup("mint");
    const job = await runJob(t.ctx, t.job, t.steps);
    expect(job.status).toBe("refunded");
    expect(job.failures).toEqual([expect.objectContaining({ step: "minting", terminal: true })]);
    expect(t.payout.state.built).toBe(1);
    expect(t.payout.state.submits).toEqual([`${PAYER}:556304:1`]);
    expect(job.refund).toMatchObject({ state: "done", to: PAYER, amountAtomic: "556304" });
    expect(t.hcs.written.map((m) => m.t)).toEqual(["revenue", "refund"]);
    expect(t.hcs.written[1]).toMatchObject({ amt: "0.556304", tag: "fixture", from: PAYER });

    // Running it again changes nothing: no second refund.
    await runJob(t.ctx, job, t.steps);
    expect(t.payout.state.built).toBe(1);
    expect(t.hcs.written).toHaveLength(2);
  });

  it("transient errors are retried up to MAX_ATTEMPTS, then refunded", async () => {
    const t = await setup();
    let n = 0;
    t.steps.finalize = async () => { n++; throw new Error("fetch failed"); };
    const job = await runJob(t.ctx, t.job, t.steps);
    expect(n).toBe(3);
    expect(job.status).toBe("refunded");
    expect(job.failures!.map((f) => f.terminal)).toEqual([false, false, true]);
  });

  it("a reverted transaction is terminal at once", async () => {
    const t = await setup();
    t.steps.mint = async () => { throw new Error("sepolia.registerName reverted: 0xabc"); };
    const job = await runJob(t.ctx, t.job, t.steps);
    expect(job.status).toBe("refunded");
    expect(job.failures).toHaveLength(1);
  });

  it("resumed refund after a crash reuses the persisted transaction", async () => {
    const t = await setup();
    // Crash state: refund built and persisted, submitted, process died before confirming.
    t.job.status = "refunding";
    const built = await t.payout.p.build(PAYER, 556304n, "m");
    t.job.refund = { state: "sent", ...built, amountAtomic: "556304", to: PAYER, at: new Date().toISOString() };
    await t.payout.p.submit(built.bytes);
    await t.store.save(t.job);
    const job = await runJob(t.ctx, (await t.store.get(t.job.id))!, t.steps);
    expect(job.status).toBe("refunded");
    expect(t.payout.state.built).toBe(1);
    expect(t.payout.state.submits).toHaveLength(1);
  });

  it("a seller who never sets the wallet expires without a refund", async () => {
    const t = await setup();
    t.steps.awaitWallet = async () => "expired";
    const job = await runJob(t.ctx, t.job, t.steps);
    expect(job.status).toBe("expired");
    expect(t.payout.state.built).toBe(0);
  });

  it("default steps are wired", () => {
    expect(Object.keys(defaultSteps).sort()).toEqual(["awaitWallet", "finalize", "mint", "refund", "revenue"]);
    void TerminalError;
  });
});
