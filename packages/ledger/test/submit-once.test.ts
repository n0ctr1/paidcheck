import { describe, expect, it } from "vitest";
import { submitOnce, type Hcs, type SubmitIntent } from "../src/hcs.js";
import type { LedgerEntry } from "../src/entries.js";

/** A fake HCS whose mirror node never shows anything: the worst case of mirror lag. */
function fakeHcs() {
  let seq = 0;
  const hcs = {
    submits: 0,
    async findByKey() { return null; },
    async submit(topicId: string) {
      hcs.submits++;
      await new Promise((r) => setTimeout(r, 20));
      return { topicId, sequence: String(++seq), txId: `0.0.1@1.${seq}` };
    },
  };
  return hcs;
}
const line = (k: string): LedgerEntry => ({ v: 1, k, t: "cost", tag: "operational", item: "x", amt: "1", unit: "USDC", usd: "1" });

describe("submitOnce", () => {
  it("writes a key once when two copies of a record write it at the same time", async () => {
    const hcs = fakeHcs();
    const a: Record<string, SubmitIntent> = {}, b: Record<string, SubmitIntent> = {};
    const [x, y] = await Promise.all([
      submitOnce(hcs as unknown as Hcs, "0.0.9", line("k1"), undefined, async (i) => { a.k1 = i; }),
      submitOnce(hcs as unknown as Hcs, "0.0.9", line("k1"), undefined, async (i) => { b.k1 = i; }),
    ]);
    expect(hcs.submits).toBe(1);
    expect(x.sequence).toBe(y.sequence);
    expect(b.k1?.sequence).toBe(x.sequence);
  });

  it("does not write again from a stale copy right after the first write", async () => {
    const hcs = fakeHcs();
    await submitOnce(hcs as unknown as Hcs, "0.0.9", line("k2"), undefined, async () => {});
    await submitOnce(hcs as unknown as Hcs, "0.0.9", line("k2"), undefined, async () => {});
    expect(hcs.submits).toBe(1);
  });
});
