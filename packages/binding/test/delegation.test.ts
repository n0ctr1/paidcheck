import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { checkPayee, delegationMessage, signDelegation, type Identity, type Reads } from "../src/index.js";

const identity: Identity = { chainId: 296n, registry: "0x8004A818BFB912233c491871b3d84c89A494BD9e", agentId: 233n, caip10: "eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e" };
const wallet = privateKeyToAccount(generatePrivateKey());
const now = 1_800_000_000n;
const endpoint = "https://api.paidcheck.dev/fixtures/weather";

function reads(payees: { network: string; payTo: string }[]): Reads {
  return {
    block: 100n, owner: wallet.address, agentWallet: wallet.address, agentWalletCode: "0x",
    walletEvent: { block: 42n, value: wallet.address.toLowerCase() as `0x${string}` },
    registration: { services: [{ name: "web", endpoint }, { name: "x402", endpoint, payees }] },
  };
}

async function requirement(over: Partial<Parameters<typeof delegationMessage>[0]> = {}) {
  const m = delegationMessage({ identity, agentWallet: wallet.address, walletSetAt: 42n, network: "hedera:testnet", payTo: "0.0.11721904", asset: "0.0.429274", endpoint, now, ...over });
  const delegation = await signDelegation(wallet, identity, m);
  return { scheme: "exact", network: "hedera:testnet", asset: "0.0.429274", amount: "1000", payTo: "0.0.11721904", extra: { erc8004: { registry: identity.caip10, agentId: "233", delegation } } };
}

describe("issued delegation", () => {
  const declared = [{ network: "hedera:testnet", payTo: "0.0.11721904" }];

  it("a Hedera payTo becomes verified-delegation under strict ERC-8478", async () => {
    const a = await checkPayee({ requirement: await requirement(), resourceUrl: endpoint, identity, now }, reads(declared));
    expect(a.outcome).toBe("verified-delegation");
  });

  it("an impostor reusing the delegation with its own payTo fails pay-to", async () => {
    const req = { ...(await requirement()), payTo: "0.0.10399372" };
    const a = await checkPayee({ requirement: req, resourceUrl: endpoint, identity, now }, reads([...declared, { network: "hedera:testnet", payTo: "0.0.10399372" }]));
    expect(a).toMatchObject({ outcome: "invalid-delegation", delegationRule: "pay-to" });
  });

  it("without a payees entry the delegation is not-declared", async () => {
    const a = await checkPayee({ requirement: await requirement(), resourceUrl: endpoint, identity, now }, reads([]));
    expect(a).toMatchObject({ outcome: "invalid-delegation", delegationRule: "not-declared" });
  });

  it("a rotated wallet (newer walletSetAt) revokes it; expiry is enforced", async () => {
    const r = reads(declared);
    r.walletEvent = { block: 43n, value: r.walletEvent!.value };
    expect((await checkPayee({ requirement: await requirement(), resourceUrl: endpoint, identity, now }, r)).delegationRule).toBe("wallet-set-at");
    const later = now + 31n * 86_400n;
    expect((await checkPayee({ requirement: await requirement(), resourceUrl: endpoint, identity, now: later }, reads(declared))).delegationRule).toBe("window");
  });

  it("refuses windows over 90 days and foreign signers", async () => {
    expect(() => delegationMessage({ identity, agentWallet: wallet.address, walletSetAt: 1n, network: "n", payTo: "p", asset: "a", endpoint, now, seconds: 90n * 86_400n })).toThrow(/90 days/);
    const m = delegationMessage({ identity, agentWallet: wallet.address, walletSetAt: 1n, network: "n", payTo: "p", asset: "a", endpoint, now });
    await expect(signDelegation(privateKeyToAccount(generatePrivateKey()), identity, m)).rejects.toThrow(/agent wallet/);
  });
});
