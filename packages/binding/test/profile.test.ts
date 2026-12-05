/**
 * ENS checks I2-I5, the Hedera profile and the tier, with records built by the same encoders
 * /mint uses and consents signed by a throwaway key.
 */
import { describe, expect, it } from "vitest";
import { getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  encodeAccountProof,
  encodeAccounts,
  encodePaymentPreference,
  ensip25Key,
  consentDomain,
  consentTypes,
  namehash,
} from "@paidcheck/ens-v2";
import { checkEns, checkHederaPayee, tierOf, type EnsReads, type Identity, type PaymentRequirement } from "../src/index.js";

const SEPOLIA = 11155111;
const seller = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());
const USDC_EVM = getAddress("0x0000000000000000000000000000000000068cda"); // 0.0.429274
const identity: Identity = {
  chainId: 296n, registry: getAddress("0x8004A818BFB912233c491871b3d84c89A494BD9e"), agentId: 229n,
  caip10: "eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e",
};
const name = "demo2.paidcheck.eth";
const req: PaymentRequirement = { scheme: "exact", network: "hedera:testnet", asset: "0.0.429274", amount: "1000", payTo: "0.0.11721904" };
const resourceUrl = "https://demo2.example/x402/weather";
const now = 1_800_000_000n;

async function consent(signer = seller, account: Address = seller.address, expiresAt = now + 86_400n): Promise<Hex> {
  const sig = await signer.signTypedData({
    domain: consentDomain(SEPOLIA), types: consentTypes, primaryType: "Consent",
    message: { node: namehash(name), accountChainId: 296n, account, expiresAt },
  });
  return encodeAccountProof(expiresAt, sig);
}

async function reads(over: Partial<EnsReads> = {}): Promise<EnsReads> {
  return {
    name, recordsChainId: SEPOLIA, block: 1n,
    texts: {
      [ensip25Key(296, identity.registry, 229n)]: "1",
      "agent-endpoint[web]": "https://demo2.example/x402",
    },
    accounts: encodeAccounts([seller.address]),
    accountProof: await consent(),
    paymentPreference: encodePaymentPreference([{ chainId: 296, token: USDC_EVM }]),
    ...over,
  };
}

const input = { requirement: req, resourceUrl, identity, claimedName: name, payeeEvm: seller.address, assetEvm: USDC_EVM, now };

describe("ENS checks I2-I5", () => {
  it("all records agree: ens-verified", async () => {
    const a = await checkEns(input, await reads());
    expect(a).toEqual({ outcome: "ens-verified", name, checks: { I2: "pass", I3: "pass", I4: "pass", I5: "pass" } });
  });

  it("no name claimed, or no ENSIP-25 record: ens-unlinked", async () => {
    expect((await checkEns({ ...input, claimedName: undefined }, null)).outcome).toBe("ens-unlinked");
    const r = await reads();
    r.texts = { "agent-endpoint[web]": "https://demo2.example/x402" };
    expect((await checkEns(input, r)).outcome).toBe("ens-unlinked");
  });

  it("a name that is unregistered or expired vouches for nothing, whatever its resolver answers", async () => {
    const r = await reads();
    r.registration = { active: false, owner: "0x0000000000000000000000000000000000000000", expiry: 0n };
    expect(await checkEns(input, r)).toEqual({ outcome: "ens-unlinked", name, registered: false, checks: { I2: "absent", I3: "absent", I4: "absent", I5: "absent" } });
    r.registration = { active: true, owner: "0x2FE40599728586D9044d5A7388c202e9D7A0905E", expiry: 1827884892n };
    expect((await checkEns(input, r)).outcome).toBe("ens-verified");
  });

  it("I5: HBAR (asset 0.0.0) matches the native entry of the payment preference (ENSIP-31: empty target)", async () => {
    const hbar = { ...input, requirement: { ...req, asset: "0.0.0" }, assetEvm: "0x0000000000000000000000000000000000000000" as Address };
    expect((await checkEns(hbar, await reads())).checks.I5).toBe("fail");
    const both = await reads({ paymentPreference: encodePaymentPreference([{ chainId: 296, token: USDC_EVM }, { chainId: 296 }]) });
    expect((await checkEns(hbar, both)).checks.I5).toBe("pass");
    expect((await checkEns(input, both)).checks.I5).toBe("pass");
    const nativeOnly = await reads({ paymentPreference: encodePaymentPreference([{ chainId: 296 }]) });
    expect((await checkEns(input, nativeOnly)).checks.I5).toBe("fail");
  });

  it("I3: another origin than the name's endpoints contradicts it", async () => {
    const a = await checkEns({ ...input, resourceUrl: "https://impostor.example/x402/weather" }, await reads());
    expect(a.outcome).toBe("ens-mismatch");
    expect(a.checks.I3).toBe("fail");
  });

  it("I4: a payee not in accounts, or a consent by someone else or expired, fails", async () => {
    expect((await checkEns({ ...input, payeeEvm: other.address }, await reads())).checks.I4).toBe("fail");
    expect((await checkEns(input, await reads({ accountProof: await consent(other) }))).checks.I4).toBe("fail");
    expect((await checkEns(input, await reads({ accountProof: await consent(seller, seller.address, now - 1n) }))).checks.I4).toBe("fail");
    expect((await checkEns(input, await reads({ accounts: "0x" }))).checks.I4).toBe("absent");
  });

  it("I5: another network or asset than the preference fails", async () => {
    expect((await checkEns({ ...input, assetEvm: other.address }, await reads())).checks.I5).toBe("fail");
    const base = await checkEns({ ...input, requirement: { ...req, network: "eip155:8453" } }, await reads());
    expect(base.checks.I5).toBe("fail");
  });
});

describe("Hedera profile", () => {
  const acct = { account: "0.0.11721904", evmAddress: seller.address, keyAddress: seller.address };

  it("payTo whose alias and current key are the agent wallet: verified-alias", () => {
    expect(checkHederaPayee(req, identity, seller.address, "0x", acct).outcome).toBe("verified-alias");
  });

  it("the alias alone is not enough once the key was rotated", () => {
    expect(checkHederaPayee(req, identity, seller.address, "0x", { ...acct, keyAddress: other.address }).outcome).toBe("alias-mismatch");
  });

  it("an account of someone else, or not read", () => {
    expect(checkHederaPayee(req, identity, other.address, "0x", acct).outcome).toBe("alias-mismatch");
    expect(checkHederaPayee(req, identity, seller.address, "0x", undefined).outcome).toBe("not-read");
    expect(checkHederaPayee({ ...req, network: "eip155:8453" }, identity, seller.address, "0x", acct).outcome).toBe("not-hedera");
  });
});

describe("tier", () => {
  it("bound only when the payee is verified and ENS does not contradict it", () => {
    expect(tierOf({ erc8478: "verified-delegation", hedera: "verified-alias", ens: "ens-verified" })).toBe("bound");
    expect(tierOf({ erc8478: "mismatch", hedera: "verified-alias", ens: "ens-verified" })).toBe("bound");
    expect(tierOf({ erc8478: "verified-wallet", hedera: "not-hedera", ens: "ens-unlinked" })).toBe("bound");
    expect(tierOf({ erc8478: "verified-wallet", hedera: "not-hedera", ens: "ens-mismatch" })).toBe("mismatch");
  });

  it("mismatch, unbound and not-read", () => {
    expect(tierOf({ erc8478: "mismatch", hedera: "alias-mismatch", ens: "ens-verified" })).toBe("mismatch");
    expect(tierOf({ erc8478: "invalid-delegation", hedera: "verified-alias", ens: "ens-verified" })).toBe("mismatch");
    expect(tierOf({ erc8478: "no-identity", hedera: "not-hedera", ens: "ens-unlinked" })).toBe("unbound");
    expect(tierOf({ erc8478: "owner-only", hedera: "not-hedera", ens: "ens-unlinked" })).toBe("unbound");
    expect(tierOf({ erc8478: "not-read", hedera: "not-hedera", ens: "ens-verified" })).toBe("not-read");
    expect(tierOf({ erc8478: "verified-wallet", hedera: "not-hedera", ens: "ens-verified" }, false)).toBe("not-read");
  });
});
