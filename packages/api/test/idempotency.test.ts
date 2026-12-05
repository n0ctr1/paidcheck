import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { encodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { idempotency } from "../src/idempotency.js";

/** A paid route: 402 without a payment, a settled answer with one. Counts charges. */
function seller() {
  let charges = 0;
  const app = new Hono();
  app.use("/r", idempotency());
  app.post("/r", async (c) => {
    if (!c.req.header("payment-signature")) return c.json({ error: "pay" }, 402);
    charges++;
    c.header("PAYMENT-RESPONSE", encodePaymentResponseHeader({ success: true, transaction: `0.0.1@${charges}.0`, network: "hedera:testnet", payer: "0.0.2" }));
    return c.json({ n: charges, body: await c.req.json() });
  });
  return { app, charges: () => charges };
}
const post = (app: Hono, body: unknown, headers: Record<string, string>) =>
  app.request("/r", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });

describe("Idempotency-Key on paid routes", () => {
  it("a retry with the same key gets the first answer, no 402 and no second charge", async () => {
    const s = seller();
    const first = await post(s.app, { a: 1 }, { "Idempotency-Key": "k1", "payment-signature": "x" });
    expect(first.status).toBe(200);
    const retry = await post(s.app, { a: 1 }, { "Idempotency-Key": "k1" });
    expect(retry.status).toBe(200);
    expect(retry.headers.get("Idempotent-Replayed")).toBe("true");
    expect(retry.headers.get("PAYMENT-RESPONSE")).toBe(first.headers.get("PAYMENT-RESPONSE"));
    expect(await retry.json()).toEqual({ n: 1, body: { a: 1 } });
    expect(s.charges()).toBe(1);
  });

  it("the same key with another body is 422; unpaid answers are not stored", async () => {
    const s = seller();
    expect((await post(s.app, { a: 1 }, { "Idempotency-Key": "k2" })).status).toBe(402);
    expect((await post(s.app, { a: 1 }, { "Idempotency-Key": "k2", "payment-signature": "x" })).status).toBe(200);
    expect((await post(s.app, { a: 2 }, { "Idempotency-Key": "k2" })).status).toBe(422);
    expect((await post(s.app, { a: 1 }, { "payment-signature": "x" })).status).toBe(200);
    expect(s.charges()).toBe(2);
  });

  it("a retry carrying the same payment-identifier id is not charged again", async () => {
    const s = seller();
    const signed = (id: string, amount = "5000") => encodePaymentSignatureHeader({
      x402Version: 2, payload: {}, extensions: { "payment-identifier": { info: { required: false, id } } },
      accepted: { scheme: "exact", network: "hedera:testnet", amount, asset: "0.0.429274", payTo: "0.0.1", maxTimeoutSeconds: 60, extra: {} },
    } as never);
    const first = await post(s.app, { a: 1 }, { "payment-signature": signed("pay_0123456789abcdef") });
    const retry = await post(s.app, { a: 1 }, { "payment-signature": signed("pay_0123456789abcdef") });
    expect(retry.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await retry.json()).toEqual(await first.json());
    expect(retry.headers.get("Repr-Digest")).toMatch(/^sha-256=:.+=:$/);
    const conflict = await post(s.app, { a: 2 }, { "payment-signature": signed("pay_0123456789abcdef") });
    expect(conflict.status).toBe(422);
    expect(await conflict.json()).toMatchObject({ differs: ["body"], original: { transaction: "0.0.1@1.0" } });
    const other = await post(s.app, { a: 1 }, { "payment-signature": signed("pay_0123456789abcdef", "6000") });
    expect(await other.json()).toMatchObject({ differs: ["payment (network, asset, amount)"] });
    expect((await post(s.app, { a: 1 }, { "payment-signature": signed("pay_fedcba9876543210") })).status).toBe(200);
    expect(s.charges()).toBe(2);
  });
});
