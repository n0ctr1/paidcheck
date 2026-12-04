/**
 * Watch with fake chains: a bound seller stays untouched; a moved payTo is confirmed by a
 * second read, then an unbound verdict goes to HCS, paidcheck:bound is cleared on Sepolia and
 * the gas is booked; when the payee is bound again the record points at a new bound verdict.
 * An unreadable endpoint changes nothing.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData } from "viem";
import { permissionedResolverAbi } from "@paidcheck/ens-v2";
import type { MintJob, MinterContext } from "@paidcheck/minter";
import type { CheckReport } from "@paidcheck/readers";
import { Watch } from "../src/watch.js";

afterEach(() => vi.unstubAllGlobals());

const job = {
  id: "0123456789abcdef", name: "weather.paidcheck.eth", status: "done", agentId: "233", resolver: "0x00000000000000000000000000000000000000aa",
  input: { seller: { accountId: "0.0.1", evm: "0x00000000000000000000000000000000000000bb" }, endpoint: "https://seller.example/x402" },
  txs: {}, hcs: {},
} as unknown as MintJob;

const report = (tier: CheckReport["tier"], payTo = "0.0.1") => ({
  resource: "https://seller.example/x402", payTo, network: "hedera:testnet", tier,
  outcomes: tier === "bound" ? { erc8478: "verified-delegation", hedera: "verified-alias", ens: "ens-verified" } : { erc8478: "invalid-delegation", hedera: "alias-mismatch", ens: "ens-mismatch" },
  ens: { checks: { I2: "pass", I3: "pass", I4: tier === "bound" ? "pass" : "fail", I5: "pass" }, bound: "0.0.2@4" },
  identity: { agentWallet: "0x00000000000000000000000000000000000000bb" },
  readAt: [{ chain: "eip155:296", block: "10" }, { chain: "eip155:11155111", block: "20" }],
}) as unknown as CheckReport;

async function setup() {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ current_rate: { cent_equivalent: 5, hbar_equivalent: 1 }, timestamp: "1" })));
  const written: { t: string; k: string; verdict?: string; reason?: string }[] = [];
  const sent: string[] = [];
  const ctx = {
    store: { list: async () => [job] }, topics: { ledger: "0.0.1", verdicts: "0.0.2" }, mirrorUrl: "https://m",
    hcs: {
      findByKey: async () => null,
      submit: async (_t: string, m: { t: string; k: string }) => { written.push(m); return { topicId: _t, sequence: String(written.length), txId: `t${written.length}` }; },
    },
    sepolia: {
      name: "sepolia", pollingInterval: 1,
      wallet: { account: {}, chain: {}, prepareTransactionRequest: async (r: { data: string }) => r, signTransaction: async (r: { data: `0x${string}` }) => { sent.push(r.data); return `0x${sent.length.toString(16).padStart(2, "0")}`; } },
      pc: {
        sendRawTransaction: async () => "0x", getTransactionReceipt: async () => null,
        waitForTransactionReceipt: async () => ({ status: "success", gasUsed: 50_000n, effectiveGasPrice: 1_000_000_000n, blockNumber: 1n }),
        readContract: async ({ functionName }: { functionName: string }) =>
          ({ description: "ETH / USD", decimals: 8, latestRoundData: [1n, 300_000_000_000n, 0n, 1_800_000_000n, 1n] } as Record<string, unknown>)[functionName],
      },
    },
  } as unknown as MinterContext;
  const reads: (CheckReport | { error: string })[] = [];
  const w = new Watch(ctx, () => ({}) as never, await mkdtemp(join(tmpdir(), "pc-watch-")), async () => reads.shift() ?? { error: "no more reads" });
  const boundText = () => sent.map((d) => decodeFunctionData({ abi: permissionedResolverAbi, data: d as `0x${string}` }).args![2]);
  return { w, reads, written, sent, boundText };
}

describe("watch", () => {
  it("leaves a bound seller alone and ignores an unreadable endpoint", async () => {
    const t = await setup();
    t.reads.push(report("bound"), { error: "timeout" });
    expect((await t.w.one(job)).watch).toMatchObject({ state: "bound", changes: 0, last: { ok: true, tier: "bound" } });
    expect((await t.w.one(job)).watch).toMatchObject({ state: "bound", last: { ok: false, error: "timeout" } });
    expect(t.written).toHaveLength(0);
    expect(t.sent).toHaveLength(0);
  });

  it("a single bad read is not enough: the change needs a confirming read", async () => {
    const t = await setup();
    t.reads.push(report("mismatch", "0.0.9"), report("bound"));
    expect((await t.w.one(job)).watch.state).toBe("bound");
    expect(t.sent).toHaveLength(0);
  });

  it("moved payTo: unbound verdict, paidcheck:bound cleared, gas booked; restored when bound again", async () => {
    const t = await setup();
    t.reads.push(report("mismatch", "0.0.9"), report("mismatch", "0.0.9"));
    const revoked = await t.w.one(job);
    expect(revoked.watch).toMatchObject({ state: "revoked", changes: 1 });
    expect(t.written.map((m) => m.t)).toEqual(["verdict", "cost"]);
    expect(t.written[0]).toMatchObject({ verdict: "unbound", reason: expect.stringContaining("mismatch") });
    expect(t.boundText()).toEqual([""]);

    t.reads.push(report("bound"), report("bound"));
    const back = await t.w.one(job);
    expect(back.watch).toMatchObject({ state: "bound", changes: 2 });
    expect(t.written[2]).toMatchObject({ t: "verdict", verdict: "bound" });
    expect(t.boundText()).toEqual(["", "0.0.2@3"]);
    expect(back.watch.history.map((h) => h.state)).toEqual(["revoked", "bound"]);
  });
});
