import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LedgerEntry, SubmitIntent } from "@paidcheck/ledger";
import { FeeBook } from "../src/fees.js";

afterEach(() => vi.unstubAllGlobals());

function fakeHcs(fees: Record<string, bigint | null>) {
  const written: LedgerEntry[] = [];
  return {
    written,
    hcs: {
      findByKey: async () => null,
      submit: async (_t: string, m: LedgerEntry) => { written.push(m); return { topicId: "0.0.1", sequence: String(written.length), txId: `fee${written.length}` }; },
      feeOf: async (i: { txId?: string }) => fees[i.txId ?? ""] ?? null,
    },
  };
}

describe("FeeBook", () => {
  it("books each HCS fee once, carries its own line's fee into the next, waits for the mirror node", async () => {
    // HBAR/USD for the px of each line
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ current_rate: { cent_equivalent: 5, hbar_equivalent: 1 }, timestamp: "1" })));
    const file = join(await mkdtemp(join(tmpdir(), "pc-fees-")), "hcs-fees.json");
    const old: SubmitIntent = { at: 1, txId: "old", feeTinybar: "999" };
    let messages: SubmitIntent[] = [old];
    const f = fakeHcs({ a: 700_000n, b: 300_000n, fee1: 500_000n, c: null });
    const book = new FeeBook(file, { hcs: f.hcs as never, topics: { ledger: "0.0.1", verdicts: "0.0.2" }, mirrorUrl: "https://m" }, {
      messages: async () => messages, bookedBefore: async () => [old],
    });

    expect(await book.run()).toBeNull(); // only messages booked before the book existed
    messages = [old, { at: 2, txId: "a" }, { at: 3, txId: "b" }, { at: 4, txId: "c" }];
    const first = await book.run();
    expect(first).toMatchObject({ t: "cost", tag: "operational", amt: "0.01", item: "hcs.fees:2 messages" });
    expect(await book.run()).toBeNull(); // nothing new from jobs or checks: the line's own fee waits

    f.hcs.feeOf = async (i: { txId?: string }) => ({ c: 100_000n, fee1: 500_000n } as Record<string, bigint>)[i.txId ?? ""] ?? null;
    const second = await book.run();
    expect(second).toMatchObject({ amt: "0.006", item: "hcs.fees:2 messages" }); // c + the first line's fee
    const state = JSON.parse(await readFile(file, "utf8"));
    expect(state.booked.sort()).toEqual(["a", "b", "c", "fee1", "old"]);
    expect(f.written.map((l) => l.k)).toEqual(["hcs-fees:1", "hcs-fees:2"]);
  });
});
