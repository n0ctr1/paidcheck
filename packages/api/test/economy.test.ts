import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MinterContext } from "@paidcheck/minter";
import { Economy, modeOf, type Balances, type Thresholds } from "../src/economy.js";

const t: Thresholds = { saving: { hbar: 100, usdc: 0, eth: 0.02 }, closing: { hbar: 20, usdc: 0, eth: 0.003 } };

describe("economy", () => {
  it("the lowest balance sets the mode", () => {
    expect(modeOf({ hbar: 900, usdc: 50, eth: 0.5 }, t).mode).toBe("normal");
    expect(modeOf({ hbar: 90, usdc: 50, eth: 0.5 }, t)).toEqual({ mode: "saving", reason: "hbar 90 < 100" });
    expect(modeOf({ hbar: 900, usdc: 50, eth: 0.001 }, t)).toEqual({ mode: "closing", reason: "eth 0.001 < 0.003" });
  });

  it("a change of mode doubles the mint margin, slows the board and is booked once on HCS", async () => {
    const written: { k: string; t: string; item: string }[] = [];
    const ctx = {
      marginUsd: "0.50", topics: { ledger: "0.0.1", verdicts: "0.0.2" },
      hcs: {
        findByKey: async () => null,
        submit: async (_t: string, m: { k: string; t: string; item: string }) => { written.push(m); return { topicId: "0.0.1", sequence: String(written.length), txId: "x" }; },
      },
    } as unknown as MinterContext;
    let b: Balances = { hbar: 900, usdc: 50, eth: 0.5 };
    const e = new Economy(ctx, { file: join(await mkdtemp(join(tmpdir(), "pc-eco-")), "economy.json"), baseMarginUsd: "0.50", thresholds: t, balances: async () => b });

    await e.tick();
    expect(e.state.mode).toBe("normal");
    expect(written).toHaveLength(0);

    b = { hbar: 90, usdc: 50, eth: 0.5 };
    await e.tick();
    await e.tick();
    expect(e.state.mode).toBe("saving");
    expect(ctx.marginUsd).toBe("1.00");
    expect(e.boardEveryMs()).toBe(2 * 60 * 60_000);
    expect(written.map((m) => m.k)).toEqual(["economy:1:saving"]);
    expect(written[0]!.item).toContain("hbar 90 < 100");

    b = { hbar: 900, usdc: 50, eth: 0.5 };
    await e.tick();
    expect(e.state.mode).toBe("normal");
    expect(ctx.marginUsd).toBe("0.50");
    expect(written.map((m) => m.k)).toEqual(["economy:1:saving", "economy:2:normal"]);
  });
});
