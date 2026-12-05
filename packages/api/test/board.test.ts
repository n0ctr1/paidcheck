import { describe, expect, it } from "vitest";
import { boardSummary, type BoardEntry, type BoardResult } from "../src/board.js";

const entry = (tier: string, bindable: boolean | null, idempotency = false): BoardEntry => ({
  network: "hedera:testnet", asset: "0.0.0", amount: "1", payTo: "0.0.1", tier, outcomes: {}, ens: null, bindable, idempotency,
});
const result = (entries: BoardEntry[], error?: string): BoardResult => ({ url: "https://x", host: "x", method: "GET", source: "s", checkedAt: "", entries, ...(error ? { error } : {}) });

describe("payee board summary", () => {
  it("counts payees by tier, bindable payees and retry-safe services", () => {
    expect(boardSummary([
      result([entry("bound", true, true)]),
      result([entry("unbound", true), entry("unbound", false)]),
      result([], "answered 404, not 402"),
    ])).toEqual({ services: 3, read: 2, payees: 3, bound: 1, unbound: 2, mismatch: 0, notRead: 0, bindable: 2, idempotent: 1 });
  });
});
