import { describe, expect, it } from "vitest";
import { encodeMessage, formatUnits, toUsd } from "../src/entries.js";

describe("amounts", () => {
  it("formats integer amounts with decimals", () => {
    expect(formatUnits(1234500000000000n, 18)).toBe("0.0012345");
    expect(formatUnits(500000n, 6)).toBe("0.5");
    expect(formatUnits(0n, 8)).toBe("0");
  });
  it("converts to USD rounding up to a micro-dollar", () => {
    expect(toUsd(10n ** 18n, 18, "3000.5")).toBe("3000.5");
    expect(toUsd(11_000_000n, 8, "0.0506")).toBe("0.005566");
    expect(toUsd(1n, 18, "3000")).toBe("0.000001");
  });
});

describe("messages", () => {
  it("refuses messages above the 1024-byte HCS chunk", () => {
    expect(() => encodeMessage({ v: 1, k: "x".repeat(2000), t: "cost", tag: "operational", item: "x", amt: "1", unit: "HBAR", usd: "0" }))
      .toThrow();
  });
});
