import { afterEach, describe, expect, it, vi } from "vitest";
import { mirrorIncomingPayment } from "../src/payment.js";

const OP = "0.0.10398276";
const tx = (body: object) => vi.stubGlobal("fetch", async () => Response.json({ transactions: [{ result: "SUCCESS", ...body }] }));

describe("mirrorIncomingPayment", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("HBAR: the payer is the debited account other than the fee payer (the facilitator)", async () => {
    tx({
      transaction_id: "0.0.7162784-1796349660-000000001",
      transfers: [
        { account: "0.0.12345", amount: -11627907 }, { account: OP, amount: 11627907 },
        { account: "0.0.7162784", amount: -120000 }, { account: "0.0.3", amount: 5000 }, { account: "0.0.98", amount: 115000 },
      ],
    });
    expect(await mirrorIncomingPayment("http://m", "0.0.7162784@1796349660.000000001", "0.0.0", OP)).toEqual({ payer: "0.0.12345", amountAtomic: 11627907n });
  });

  it("USDC: token transfers only; HBAR fee moves do not count", async () => {
    tx({
      transaction_id: "0.0.7162784-1796349660-000000001",
      transfers: [{ account: "0.0.7162784", amount: -120000 }, { account: "0.0.98", amount: 120000 }],
      token_transfers: [{ token_id: "0.0.429274", account: "0.0.12345", amount: -5000 }, { token_id: "0.0.429274", account: OP, amount: 5000 }],
    });
    expect(await mirrorIncomingPayment("http://m", "0.0.7162784@1796349660.000000001", "0.0.429274", OP)).toEqual({ payer: "0.0.12345", amountAtomic: 5000n });
    expect(await mirrorIncomingPayment("http://m", "0.0.7162784@1796349660.000000001", "0.0.0", OP)).toBeNull();
  });
});
