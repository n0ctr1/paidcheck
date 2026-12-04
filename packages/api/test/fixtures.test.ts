import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { x402ResourceServer } from "@x402/core/server";
import type { FacilitatorClient } from "@x402/core/http";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import { mountFixtures } from "@paidcheck/fixtures";

describe("fixtures", () => {
  it("serve the seller's current delegation in both 402 answers, read per request", async () => {
    const facilitator = {
      getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: "0.0.7162784" } }], extensions: [], signers: {} }),
    } as unknown as FacilitatorClient;
    const app = new Hono();
    let current: unknown = null;
    mountFixtures(app, new x402ResourceServer(facilitator).register("hedera:testnet", new ExactHederaScheme()), {
      network: "hedera:testnet", asset: "0.0.429274", amount: "1000", sellerPayTo: "0.0.1", impostorPayTo: "0.0.2",
      registry: "eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e", agentId: "233", publicBaseUrl: "https://api.example",
      delegation: async () => current,
    });
    const read = async (path: string) => {
      const res = await app.request(path);
      expect(res.status).toBe(402);
      const pr = JSON.parse(Buffer.from(res.headers.get("payment-required")!, "base64").toString("utf8"));
      return { url: pr.resource.url, a: pr.accepts[0] };
    };
    expect((await read("/fixtures/weather")).a.extra.erc8004.delegation).toBeNull();
    current = { message: { payTo: "0.0.1" }, signature: "0xabc" };
    const honest = await read("/fixtures/weather");
    const impostor = await read("/fixtures/impostor/weather");
    expect(honest).toMatchObject({ url: "https://api.example/fixtures/weather", a: { payTo: "0.0.1", extra: { erc8004: { agentId: "233", delegation: current } } } });
    expect(impostor.a).toMatchObject({ payTo: "0.0.2", extra: { erc8004: { delegation: current } } });
  });
});
