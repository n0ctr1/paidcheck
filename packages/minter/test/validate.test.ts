import { describe, expect, it } from "vitest";
import { MintInputError, requoteInput, type MintInput } from "../src/index.js";

const stored: MintInput = {
  label: "demo",
  seller: { accountId: "0.0.11721904", evm: "0x2FE40599728586D9044d5A7388c202e9D7A0905E" },
  agentContext: "ctx",
  endpoint: "https://demo.example/x402",
  consent: { expiresAt: "1827888861", signature: "0x01" },
};

describe("requoteInput", () => {
  it("takes the new input while nothing is on chain", () => {
    const incoming = { ...stored, endpoint: "https://other.example", consent: { expiresAt: "1827892783", signature: "0x02" as const } };
    expect(requoteInput(stored, incoming, false)).toBe(incoming);
  });

  it("keeps the stored consent once the resolver records are on chain", () => {
    const incoming = {
      ...stored,
      seller: { ...stored.seller, evm: stored.seller.evm.toLowerCase() as `0x${string}` },
      consent: { expiresAt: "1827892783", signature: "0x02" as const },
    };
    expect(requoteInput(stored, incoming, true).consent).toEqual(stored.consent);
  });

  it("refuses different records once steps are on chain", () => {
    expect(() => requoteInput(stored, { ...stored, endpoint: "https://other.example" }, true)).toThrow(MintInputError);
    expect(() => requoteInput(stored, { ...stored, agentContext: "other" }, true)).toThrow(MintInputError);
  });
});
