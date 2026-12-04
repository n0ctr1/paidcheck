/**
 * bindkit refuses a non-ECDSA seller account before any payment or API call.
 * Live mirror node; the accounts are picked from recent testnet accounts.
 */
import { describe, expect, it, vi } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import { NonEcdsaAccountError, mint } from "@paidcheck/bindkit";

const MIRROR = process.env.HEDERA_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com";
const API = "http://paidcheck-api.invalid";

async function recentAccount(type: string): Promise<string> {
  const res = await fetch(`${MIRROR}/api/v1/accounts?limit=100&order=desc`);
  const { accounts } = (await res.json()) as { accounts: { account: string; key: { _type: string } | null }[] };
  const a = accounts.find((x) => x.key?._type === type);
  if (!a) throw new Error(`no recent ${type} account`);
  return a.account;
}

const opts = (account: string) => ({
  api: API,
  label: "nope",
  parentName: "paidcheck.eth",
  endpoint: "https://x.example",
  agentContext: "x",
  sellerKey: generatePrivateKey(),
  sellerAccountId: account,
  mirrorUrl: MIRROR,
  hederaRpc: "https://testnet.hashio.io/api",
  maxUsd: "5",
  log: () => {},
});

describe("bindkit preflight", () => {
  it("refuses an ED25519 account and never contacts the API", async () => {
    const account = await recentAccount("ED25519");
    const spy = vi.spyOn(globalThis, "fetch");
    await expect(mint(opts(account))).rejects.toBeInstanceOf(NonEcdsaAccountError);
    expect(spy.mock.calls.some(([u]) => String(u).startsWith(API))).toBe(false);
    spy.mockRestore();
  });

  it("refuses an ECDSA account whose alias is not the local key", async () => {
    const account = await recentAccount("ECDSA_SECP256K1");
    const spy = vi.spyOn(globalThis, "fetch");
    await expect(mint(opts(account))).rejects.toThrow(/is not the address of the local key/);
    expect(spy.mock.calls.some(([u]) => String(u).startsWith(API))).toBe(false);
    spy.mockRestore();
  });
});
