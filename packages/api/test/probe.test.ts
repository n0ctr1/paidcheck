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
    expect(probePrice(1000n)).toBe(1500n + 5000n);
    expect(probePrice(1n)).toBe(2n + 5000n);
  });

  it("passes P1, P3, P4 for one exact payment to the payee", () => {
    const p = tx("a", [[OP, -1000], [SELLER, 1000]]);
    expect(evaluatePayment({ ...base, purchase: p, since: [p] })).toEqual({ P1: "pass", P3: "pass", P4: "pass" });
  });

  it("fails P1 on an overcharge and P4 when the money went elsewhere", () => {
    const p = tx("a", [[OP, -1500], [OTHER, 1500]]);
    expect(evaluatePayment({ ...base, purchase: p, since: [p] })).toMatchObject({ P1: "fail", P4: "fail" });
  });

  it("fails P3 when the replay moved money a second time", () => {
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
