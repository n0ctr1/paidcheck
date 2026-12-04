import { describe, expect, it } from "vitest";
import { decodeEvmInteropAddress, encodeEvmInteropAddress } from "../src/erc7930.js";
import { ensip25Key } from "../src/ensip25.js";

describe("ERC-7930", () => {
  it("matches the ENSIP-25 example (chain 1)", () => {
    expect(encodeEvmInteropAddress(1, "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432").toLowerCase())
      .toBe("0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432");
  });
  it("matches the ENSIP-31 examples", () => {
    expect(encodeEvmInteropAddress(8453, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913").toLowerCase())
      .toBe("0x0001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda02913");
    expect(encodeEvmInteropAddress(1)).toBe("0x00010000010100");
  });
  it("encodes Hedera testnet (296 = 0x0128) with two reference bytes", () => {
    expect(encodeEvmInteropAddress(296, "0x8004A818BFB912233c491871b3d84c89A494BD9e").toLowerCase())
      .toBe("0x00010000020128148004a818bfb912233c491871b3d84c89a494bd9e");
  });
  it("round-trips and rejects malformed input", () => {
    const enc = encodeEvmInteropAddress(296, "0x8004A818BFB912233c491871b3d84c89A494BD9e");
    expect(decodeEvmInteropAddress(enc)).toEqual({ chainId: 296n, address: "0x8004A818BFB912233c491871b3d84c89A494BD9e" });
    expect(decodeEvmInteropAddress("0x00010000010100")).toEqual({ chainId: 1n });
    expect(() => decodeEvmInteropAddress(`${enc}00`)).toThrow();
    expect(() => decodeEvmInteropAddress("0x00020000010100")).toThrow();
  });
});

describe("ENSIP-25", () => {
  it("builds the ENSIP-25 example key", () => {
    expect(ensip25Key(1, "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432", 167n))
      .toBe("agent-registration[0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432][167]");
  });
});
