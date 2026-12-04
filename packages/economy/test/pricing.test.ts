import { describe, expect, it } from "vitest";
import { buildQuote, microToUsd, usdToMicro } from "../src/pricing.js";

describe("pricing", () => {
  it("converts USD strings to micro-dollars, rounding up", () => {
    expect(usdToMicro("0.5")).toBe(500_000n);
    expect(usdToMicro("1.0000001")).toBe(1_000_001n);
    expect(microToUsd(1_250_000n)).toBe("1.25");
  });
  it("adds measured and estimated gas to the margin", () => {
    const q = buildQuote("0.50", [
      { item: "sepolia.gas", usd: "0.012345", measured: true },
      { item: "finalize.estimate", usd: "0.000101", measured: false },
    ]);
    expect(q.usd).toBe("0.512446");
    expect(q.usdcAtomic).toBe("512446");
  });
});
