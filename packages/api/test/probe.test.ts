import { describe, expect, it } from "vitest";
import { evaluatePayment, probePrice, type MirrorTx } from "../src/probe.js";

const OP = "0.0.100", SELLER = "0.0.200", OTHER = "0.0.300", USDC = "0.0.429274";
const tx = (id: string, moves: [string, number][], result = "SUCCESS"): MirrorTx => ({
  transaction_id: id, result, consensus_timestamp: "1.0",
  token_transfers: moves.map(([account, amount]) => ({ token_id: USDC, account, amount })),
});
const base = { operator: OP, payTo: SELLER, token: USDC, amount: 1000n };

describe("probe", () => {
  it("prices the service plus 50% plus the check price", () => {
    expect(probePrice(1000n)).toBe(2500n + 5000n);
    expect(probePrice(1n)).toBe(3n + 5000n);
  });

  it("passes P1, P3, P4 for one exact payment to the payee", () => {
    const p = tx("a", [[OP, -1000], [SELLER, 1000]]);
    expect(evaluatePayment({ ...base, purchase: p, since: [p] })).toEqual({ P1: "pass", P3: "pass", P4: "pass" });
  });

  it("fails P1 on an overcharge and P4 when the money went elsewhere", () => {
    const p = tx("a", [[OP, -1500], [OTHER, 1500]]);
    expect(evaluatePayment({ ...base, purchase: p, since: [p] })).toMatchObject({ P1: "fail", P4: "fail" });
  });

  it("fails P3 when the retry moved money a second time", () => {
    const p = tx("a", [[OP, -1000], [SELLER, 1000]]);
    const again = tx("b", [[OP, -1000], [SELLER, 1000]]);
    expect(evaluatePayment({ ...base, purchase: p, since: [p, again] }).P3).toBe("fail");
  });

  it("reads nothing as not-read, never as pass", () => {
    expect(evaluatePayment({ ...base, purchase: null, since: null })).toEqual({ P1: "not-read", P3: "not-read", P4: "not-read" });
    const failed = tx("a", [[OP, -1000], [SELLER, 1000]], "INSUFFICIENT_TOKEN_BALANCE");
    expect(evaluatePayment({ ...base, purchase: failed, since: [] }).P1).toBe("not-read");
    const p = tx("a", [[OP, -1000], [SELLER, 1000]]);
    expect(evaluatePayment({ ...base, purchase: p, since: null }).P3).toBe("not-read");
  });
});

describe("probe of an HBAR seller", () => {
  const tx = (id: string, op: number, seller: number): MirrorTx => ({
    transaction_id: id, result: "SUCCESS", consensus_timestamp: "1.0",
    transfers: [{ account: "0.0.7162784", amount: -30_000 }, { account: "0.0.98", amount: 30_000 }, { account: "0.0.10", amount: op }, { account: "0.0.20", amount: seller }],
  });
  it("reads HBAR moves (fees paid by the facilitator do not count)", () => {
    const one = tx("0.0.7162784-1-1", -1_000_000, 1_000_000);
    expect(evaluatePayment({ operator: "0.0.10", payTo: "0.0.20", token: "0.0.0", amount: 1_000_000n, purchase: one, since: [one] }))
      .toEqual({ P1: "pass", P3: "pass", P4: "pass" });
    const two = tx("0.0.7162784-2-2", -1_000_000, 1_000_000);
    expect(evaluatePayment({ operator: "0.0.10", payTo: "0.0.20", token: "0.0.0", amount: 1_000_000n, purchase: one, since: [one, two] }).P3).toBe("fail");
  });
});
