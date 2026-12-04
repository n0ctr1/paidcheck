import { describe, expect, it } from "vitest";
import { canBeAgentWallet, isLongZeroAddress, type MirrorAccount } from "../src/mirror.js";
import { isTransient } from "../src/retry.js";

const acct = (p: Partial<MirrorAccount>): MirrorAccount => ({
  account: "0.0.1", evmAddress: null, keyType: null, balanceTinybar: 0n, ...p,
});

describe("agent wallet eligibility", () => {
  it("detects long-zero addresses", () => {
    expect(isLongZeroAddress("0x0000000000000000000000000000000000b2d8fd")).toBe(true);
    expect(isLongZeroAddress("0xb4a546fb252a9d0f69e22fbf0566320c3217d057")).toBe(false);
  });
  it("accepts ECDSA accounts with a key-derived address and hollow accounts", () => {
    expect(canBeAgentWallet(acct({ keyType: "ECDSA_SECP256K1", evmAddress: "0xb4a546fb252a9d0f69e22fbf0566320c3217d057" }))).toBe(true);
    expect(canBeAgentWallet(acct({ keyType: null, evmAddress: "0x59cd68879988e1124da83053d79c803567680b17" }))).toBe(true);
  });
  it("rejects ED25519 and long-zero accounts", () => {
    expect(canBeAgentWallet(acct({ keyType: "ED25519", evmAddress: "0x0000000000000000000000000000000000b2d8fd" }))).toBe(false);
    expect(canBeAgentWallet(acct({ keyType: "ECDSA_SECP256K1", evmAddress: "0x0000000000000000000000000000000000b2d8fd" }))).toBe(false);
    expect(canBeAgentWallet(acct({ keyType: "ED25519", evmAddress: "0x59cd68879988e1124da83053d79c803567680b17" }))).toBe(false);
  });
});

describe("retry classification", () => {
  it("retries throttling, not reverts", () => {
    expect(isTransient(new Error("HTTP request failed. Status: 429"))).toBe(true);
    expect(isTransient(new Error("execution reverted: Not authorized"))).toBe(false);
  });
});
