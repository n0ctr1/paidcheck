import { describe, expect, it } from "vitest";
import { claimedEnsName, fetchRegistrationFile, parsePaymentRequired, X402ParseError } from "../src/index.js";

describe("x402 answer parsing", () => {
  it("a 402 that is not x402 (a host's billing page) is named as such, not as a version", () => {
    expect(() => parsePaymentRequired({ error: "billing_blocked", status: 402 }, "https://x.example")).toThrow(/not with an x402 payment request/);
    expect(() => parsePaymentRequired({ x402Version: 1, accepts: [{}] }, "https://x.example")).toThrow(/x402Version 1 is not supported/);
  });

  const answer = {
    x402Version: 2,
    resource: { url: "https://seller.example/api" },
    accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.429274", amount: "10", payTo: "0.0.5", extra: { erc8004: { registry: "eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e", agentId: "1", delegation: null } } }],
  };

  it("keeps the members ERC-8478 relies on", () => {
    const p = parsePaymentRequired(answer);
    expect(p.resourceUrl).toBe("https://seller.example/api");
    expect(p.accepts[0]).toMatchObject({ network: "hedera:testnet", payTo: "0.0.5", amount: "10" });
  });

  it("falls back to the requested URL and rejects malformed answers", () => {
    expect(parsePaymentRequired({ ...answer, resource: undefined }, "https://x.example/a").resourceUrl).toBe("https://x.example/a");
    expect(() => parsePaymentRequired({ ...answer, x402Version: 1 })).toThrow(X402ParseError);
    expect(() => parsePaymentRequired({ ...answer, accepts: [{ network: "x" }] })).toThrow(X402ParseError);
  });
});

describe("registration file", () => {
  it("decodes a data: URI in place and finds the claimed ENS name", async () => {
    const file = { type: "t", services: [{ name: "web", endpoint: "https://a.example" }, { name: "ENS", endpoint: "Demo.paidcheck.eth" }] };
    const f = await fetchRegistrationFile(`data:application/json;base64,${Buffer.from(JSON.stringify(file)).toString("base64")}`);
    expect(claimedEnsName(f)).toBe("demo.paidcheck.eth");
    await expect(fetchRegistrationFile("http://insecure.example/a.json")).rejects.toThrow();
  });
});
