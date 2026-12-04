/**
 * A mint job survives a killed process: the on-chain mint steps are killed twice right after
 * broadcasting a transaction (the worst moment: sent, receipt not yet persisted), then
 * resumed. Every step must run exactly once: the persisted transaction hashes do not
 * change and the operator nonces advance by exactly the number of job transactions.
 * Live: Hedera Testnet + Sepolia (testnet gas only, no payment). The job is then retired:
 * its name revoked and a note line explains its costs on the ledger.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseEventLogs } from "viem";
import { identityRegistryAbi } from "@paidcheck/erc8004";
import { loadMinterContext } from "@paidcheck/api";
import { retireUnpaidJob, type MintJob } from "@paidcheck/minter";

const JOBS = process.env.JOBS_DIR?.trim() || "data/jobs";

const run = (args: string[], crashAfter?: string) =>
  spawnSync("npx", ["tsx", "scripts/mint-steps.ts", ...args], {
    env: { ...process.env, ...(crashAfter ? { MINT_CRASH_AFTER_BROADCAST: crashAfter } : {}) },
    encoding: "utf8",
    timeout: 600_000,
  });

const jobFor = (name: string): MintJob => {
  const jobs = readdirSync(JOBS)
    .filter((f) => /^[0-9a-f]{16}\.json$/.test(f))
    .map((f) => JSON.parse(readFileSync(`${JOBS}/${f}`, "utf8")) as MintJob);
  const j = jobs.find((x) => x.name === name);
  if (!j) throw new Error(`no job for ${name}`);
  return j;
};

describe("mint job resume after a killed process", () => {
  it("runs every step exactly once across two crashes", async () => {
    const ctx = await loadMinterContext();
    const label = `resume-${Date.now().toString(36)}`;
    const name = `${label}.${ctx.parentName}`;
    const nonce0 = {
      hedera: await ctx.hedera.pc.getTransactionCount({ address: ctx.hedera.wallet.account.address, blockTag: "pending" }),
      sepolia: await ctx.sepolia.pc.getTransactionCount({ address: ctx.sepolia.wallet.account.address, blockTag: "pending" }),
    };

    const r1 = run(["--new", label], "hedera.register");
    expect(r1.status, r1.stderr).toBe(137);
    const j1 = jobFor(name);
    expect(j1.txs["hedera.register"]?.status).toBe("sent");
    const registerHash = j1.txs["hedera.register"]!.hash;

    const r2 = run([j1.id], "sepolia.deployResolver");
    expect(r2.status, r2.stderr).toBe(137);
    const j2 = jobFor(name);
    expect(j2.txs["hedera.register"]!.hash).toBe(registerHash);
    expect(j2.txs["sepolia.deployResolver"]?.status).toBe("sent");
    const deployHash = j2.txs["sepolia.deployResolver"]!.hash;

    const r3 = run([j1.id]);
    expect(r3.status, r3.stderr + r3.stdout).toBe(0);
    const j3 = jobFor(name);
    expect(r3.stdout).toContain("minted");
    expect(j3.txs["hedera.register"]!.hash).toBe(registerHash);
    expect(j3.txs["sepolia.deployResolver"]!.hash).toBe(deployHash);

    // One registration only, and it is the job's agent.
    const receipt = await ctx.hedera.pc.getTransactionReceipt({ hash: registerHash });
    const regs = parseEventLogs({ abi: identityRegistryAbi, eventName: "Registered", logs: receipt.logs });
    expect(regs.map((e) => e.args.agentId.toString())).toEqual([j3.agentId]);

    // Nonces advanced by exactly the job's transactions on each chain.
    const count = (chain: string) => Object.values(j3.txs).filter((t) => t.chain === chain).length;
    expect(await ctx.hedera.pc.getTransactionCount({ address: ctx.hedera.wallet.account.address, blockTag: "pending" }))
      .toBe(nonce0.hedera + count("hedera"));
    expect(await ctx.sepolia.pc.getTransactionCount({ address: ctx.sepolia.wallet.account.address, blockTag: "pending" }))
      .toBe(nonce0.sepolia + count("sepolia"));

    // Each ledger line is on HCS exactly once under its idempotency key (waits for mirror lag).
    const keys = Object.keys(j3.hcs);
    expect(keys.length).toBeGreaterThan(0);
    const counts = new Map<string, number>();
    for (let i = 0; i < 20; i++) {
      counts.clear();
      const res = await fetch(`${ctx.mirrorUrl.replace(/\/$/, "")}/api/v1/topics/${ctx.topics.ledger}/messages?order=desc&limit=100`);
      const { messages } = (await res.json()) as { messages: { message: string }[] };
      for (const m of messages) {
        try {
          const k = JSON.parse(Buffer.from(m.message, "base64").toString("utf8")).k as string;
          counts.set(k, (counts.get(k) ?? 0) + 1);
        } catch { /* not ours */ }
      }
      if (keys.every((k) => counts.has(k))) break;
      await new Promise((r) => setTimeout(r, 3_000));
    }
    for (const k of keys) expect(counts.get(k), k).toBe(1);

    await retireUnpaidJob(ctx, j3, "crash/resume test");
    expect(j3.status).toBe("abandoned");
    ctx.hcs.close();
  }, 900_000);
});
