import { describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { keccak256, stringToHex } from "viem";
import { attest, attesterOf, compile, type AttestedReport } from "../src/index.js";

const signer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const report: AttestedReport = {
  resource: "https://api.paidcheck.dev/fixtures/weather", payTo: "0.0.11721904", network: "hedera:testnet", tier: "bound",
  outcomes: { erc8478: "verified-delegation", hedera: "verified-delegation", ens: "ens-verified" },
  identity: { ens: "weather.paidcheck.eth", registry: "eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e", agentId: "42", agentWallet: "0x2FE40599728586D9044d5A7388c202e9D7A0905E" },
  readAt: [{ chain: "eip155:296", block: "1" }, { chain: "eip155:11155111", block: "2" }],
  checkedAt: "2026-12-05T00:00:00.000Z",
};

describe("PayeeAttestation", () => {
  it("signs a bound report for the agent wallet, with the evidence hash", async () => {
    const a = (await attest(signer, report, { now: 1_000_000_000_000 }))!;
    expect(a.payee).toBe(report.identity.agentWallet);
    expect(a.validUntil).toBe(String(1_000_000_000 + 600));
    expect(a.evidence).toBe(keccak256(stringToHex(a.evidenceJson)));
    expect(JSON.parse(a.evidenceJson).readAt).toEqual(report.readAt);
    expect(await attesterOf(a)).toBe(signer.address);
  });

  it("gives nothing for any other tier or without an agent wallet", async () => {
    for (const tier of ["mismatch", "unbound", "not-read"]) expect(await attest(signer, { ...report, tier })).toBeNull();
    expect(await attest(signer, { ...report, identity: { ...report.identity, agentWallet: null } })).toBeNull();
  });

  it("compiles the guard and the token for Cancun", () => {
    const c = compile();
    expect(c.PayeeGuard.bytecode.length).toBeGreaterThan(100);
    expect(c.TestUSD.abi.some((x) => x.type === "function" && x.name === "mint")).toBe(true);
  });
});
