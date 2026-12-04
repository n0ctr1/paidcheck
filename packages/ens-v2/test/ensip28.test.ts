import { describe, expect, it } from "vitest";
import { decodeAbiParameters, encodeAbiParameters, hashTypedData, keccak256, toHex, recoverTypedDataAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  accountProofKey, accountsKey, consentDomain, consentTypes, encodeAccountProof, encodeAccounts,
} from "../src/ensip28.js";
import { encodePaymentPreference } from "../src/ensip31.js";

describe("ENSIP-28", () => {
  it("Consent type hash matches the spec", () => {
    expect(keccak256(toHex("Consent(bytes32 node,uint256 accountChainId,address account,uint256 expiresAt)")))
      .toBe("0x8dff32c14409d396587044aa7663b77f60b1d374ec13710f3f0acdc3a810a94d");
  });
  it("Sepolia domain separator matches the spec", () => {
    const domainTypeHash = keccak256(toHex("EIP712Domain(string name,string version,uint256 chainId)"));
    expect(domainTypeHash).toBe("0xc2f8787176b8ac6bf7215b4adcc1e069bf4ab82d9ab1df05a57a91d425935b6e");
    const sep = keccak256(encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }],
      [domainTypeHash, keccak256(toHex("ENS Name Owned Accounts")), keccak256(toHex("1")), 11155111n],
    ));
    expect(sep).toBe("0x0e8de794261382cbb6e04b05bebc36d7e32e3461ee7f992d81fb7236a1419cd6");
  });
  it("keys use base-10 chain ids and lowercase accounts", () => {
    expect(accountsKey(296)).toBe("accounts[296]");
    expect(accountProofKey(296, "0x2FE40599728586D9044d5A7388c202e9D7A0905E"))
      .toBe("accounts[296][0x2fe40599728586d9044d5a7388c202e9d7a0905e]");
  });
  it("consent signature recovers and the proof decodes", async () => {
    const acct = privateKeyToAccount(generatePrivateKey());
    const message = { node: keccak256(toHex("x")), accountChainId: 296n, account: acct.address, expiresAt: 123n };
    const signature = await acct.signTypedData({ domain: consentDomain(11155111), types: consentTypes, primaryType: "Consent", message });
    expect(await recoverTypedDataAddress({ domain: consentDomain(11155111), types: consentTypes, primaryType: "Consent", message, signature }))
      .toBe(acct.address);
    const [exp, sig] = decodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], encodeAccountProof(123n, signature));
    expect(exp).toBe(123n);
    expect(sig).toBe(signature);
    expect(hashTypedData({ domain: consentDomain(11155111), types: consentTypes, primaryType: "Consent", message })).toMatch(/^0x/);
    expect(decodeAbiParameters([{ type: "address" }], encodeAccounts([acct.address]))[0]).toBe(acct.address);
  });
});

describe("ENSIP-31", () => {
  it("reproduces the spec's concatenated example", () => {
    expect(encodePaymentPreference([
      { chainId: 1, token: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" },
      { chainId: 8453, token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
      { chainId: 1 },
    ]).toLowerCase()).toBe(
      "0x00010000010114a0b86991c6218b36c1d19d4a2e9eb0ce3606eb480001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda0291300010000010100",
    );
  });
});
