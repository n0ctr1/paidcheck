import { afterEach, describe, expect, it, vi } from "vitest";
import { cached, readBook } from "../src/public.js";

const msg = (seq: number, m: object) => ({ sequence_number: seq, consensus_timestamp: "1796360442.000000001", message: Buffer.from(JSON.stringify(m)).toString("base64") });

afterEach(() => vi.unstubAllGlobals());

describe("readBook", () => {
  it("sums the ledger topic by type and tag; fixture revenue is never real revenue", async () => {
    const pages = [
      { messages: [
        msg(1, { v: 1, k: "a", t: "seed", tag: "seed", item: "seed", amt: "20", unit: "USDC", usd: "20" }),
        msg(2, { v: 1, k: "b", t: "revenue", tag: "real", item: "mint", amt: "0.7", unit: "USDC", usd: "0.7", from: "0.0.9" }),
        msg(3, { v: 1, k: "c", t: "revenue", tag: "fixture", item: "mint", amt: "0.6", unit: "USDC", usd: "0.6" }),
      ], links: { next: "/api/v1/topics/0.0.1/messages?page=2" } },
      { messages: [
        msg(4, { v: 1, k: "d", t: "cost", tag: "operational", item: "sepolia.gas", amt: "0.01", unit: "ETH", usd: "0.05" }),
        msg(5, { v: 1, k: "e", t: "verdict" }),
        { sequence_number: 6, consensus_timestamp: "1.0", message: "bm90IGpzb24=" },
      ], links: { next: null } },
    ];
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (u: string) => { urls.push(u); return new Response(JSON.stringify(pages.shift())); });
    const b = await readBook("https://mirror.example/", "0.0.1");
    expect(urls[1]).toBe("https://mirror.example/api/v1/topics/0.0.1/messages?page=2");
    expect(b.usd).toMatchObject({ revenueReal: "0.700000", revenueFixture: "0.600000", costs: "0.050000", seed: "20.000000", netReal: "0.650000" });
    expect(b.lines.map((l) => l.seq)).toEqual(["4", "3", "2", "1"]);
  });

  it("counts a line written twice under the same key once", async () => {
    const line = { v: 1, k: "probe:x:revenue", t: "revenue", tag: "fixture", item: "probe", amt: "0.0065", unit: "USDC", usd: "0.0065" };
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ messages: [msg(1, line), msg(2, line)], links: { next: null } })));
    const b = await readBook("https://mirror.example", "0.0.1");
    expect(b.usd.revenueFixture).toBe("0.006500");
    expect(b.lines.map((l) => l.seq)).toEqual(["1"]);
  });
});

describe("cached", () => {
  it("shares one read between concurrent callers and refreshes after the ttl", async () => {
    let n = 0;
    const get = cached(1_000, async () => ++n);
    expect(await Promise.all([get(), get()])).toEqual([1, 1]);
    vi.useFakeTimers({ now: Date.now() + 2_000, toFake: ["Date"] });
    expect(await get()).toBe(2);
    vi.useRealTimers();
  });
});
