/**
 * M1: ERC-8004 agent on Hedera Testnet <-> ENS name, both directions, plus the
 * seller-only controls on the agent wallet.
 *
 * Input: agentId from deployments/hedera-testnet.json (written by `npm run m1:agent`);
 * everything else is read from chain.
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { ERC8004_TESTNET, identityRegistryAbi, type Eip712Domain } from "@paidcheck/erc8004";
import { decodeEvmInteropAddress } from "@paidcheck/ens-v2";
import { HEDERA_TESTNET_CHAIN_ID, canBeAgentWallet, getMirrorAccount } from "@paidcheck/hedera";
import { agentWalletDeadline, signAgentWallet } from "@paidcheck/bindkit";
import { loadSepolia } from "../../scripts/lib/sepolia.js";
import { loadHedera } from "../../scripts/lib/hedera.js";
import { readAgentLink, type AgentLink } from "../../scripts/lib/agent.js";
import { revertOf } from "./helpers.js";

const sep = loadSepolia();
const hed = loadHedera();
const registry = ERC8004_TESTNET.identityRegistry;
const SELLER = hed.seller.account.address;
const sellerName = `${process.env.SELLER_LABEL?.trim() || "seller"}.${sep.parentName}`;
const agentId = BigInt(JSON.parse(readFileSync("deployments/hedera-testnet.json", "utf8")).agentId);
let link: AgentLink;
let domain: Eip712Domain;

beforeAll(async () => {
  link = await readAgentLink(hed.pc, sep.publicClient, agentId);
  const d = await hed.pc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "eip712Domain" });
  domain = { name: d[1], version: d[2], chainId: Number(d[3]), verifyingContract: d[4] };
});

describe("registry -> name", () => {
  it("the registration file (data: URI) claims the seller's ENS name and lists this agent", () => {
    expect(link.claimedName).toBe(sellerName);
    expect(link.fileListsAgent).toBe(true);
    expect(link.file.services.some((s) => s.name === "web")).toBe(true);
  });
});

describe("name -> registry (ENSIP-25)", () => {
  it("the key encodes chain 296 and the IdentityRegistry as an ERC-7930 address", () => {
    const m = link.ensip25Key.match(/^agent-registration\[(0x[0-9a-f]+)\]\[(\d+)\]$/);
    expect(m).not.toBeNull();
    expect(decodeEvmInteropAddress(m![1] as `0x${string}`)).toEqual({ chainId: 296n, address: registry });
    expect(BigInt(m![2]!)).toBe(agentId);
  });
  it("the record on the name is non-empty, so both directions agree", () => {
    expect(link.ensip25Value).toBe("1");
    expect(link.linked).toBe(true);
  });
});

describe("ownership and agent wallet", () => {
  it("the seller owns the agent and is its agent wallet", () => {
    expect(link.owner).toBe(SELLER);
    expect(link.agentWallet).toBe(SELLER);
  });

  it("the seller's Hedera account is ECDSA with its key-derived EVM address", async () => {
    const a = await getMirrorAccount(hed.mirrorUrl, SELLER);
    expect(a?.keyType).toBe("ECDSA_SECP256K1");
    expect(a?.evmAddress).toBe(SELLER);
    expect(a && canBeAgentWallet(a)).toBe(true);
  });

  it("EIP-712 domain read from chain is ERC8004IdentityRegistry v1 on chain 296", () => {
    expect(domain).toEqual({ name: "ERC8004IdentityRegistry", version: "1", chainId: HEDERA_TESTNET_CHAIN_ID, verifyingContract: registry });
  });
});

describe("only the seller controls the agent wallet (simulated)", () => {
  const sim = (from: typeof hed.seller.account, args: readonly unknown[]) =>
    revertOf(hed.pc, from, registry, identityRegistryAbi, "setAgentWallet", args);

  it("the operator, no longer the owner, cannot set it", async () => {
    const ts = (await hed.pc.getBlock()).timestamp;
    const deadline = agentWalletDeadline(ts);
    const sig = await signAgentWallet(hed.seller.account, domain, { agentId, owner: SELLER, deadline });
    expect(await sim(hed.operator.account, [agentId, SELLER, deadline, sig])).toEqual({ name: "Error", args: ["Not authorized"] });
  });

  it("a wallet that did not sign cannot be set", async () => {
    const other = privateKeyToAccount(generatePrivateKey());
    const ts = (await hed.pc.getBlock()).timestamp;
    const deadline = agentWalletDeadline(ts);
    const sigBySeller = await signAgentWallet(hed.seller.account, domain, { agentId, owner: SELLER, deadline });
    expect(await sim(hed.seller.account, [agentId, other.address, deadline, sigBySeller])).toEqual({ name: "Error", args: ["invalid wallet sig"] });
  });

  it("a signature with a deadline beyond 5 minutes is rejected", async () => {
    const ts = (await hed.pc.getBlock()).timestamp;
    const deadline = ts + 3600n;
    const sig = await signAgentWallet(hed.seller.account, domain, { agentId, owner: SELLER, deadline });
    expect(await sim(hed.seller.account, [agentId, SELLER, deadline, sig])).toEqual({ name: "Error", args: ["deadline too far"] });
  });

  it("the seller's own fresh signature would be accepted", async () => {
    const ts = (await hed.pc.getBlock()).timestamp;
    const deadline = agentWalletDeadline(ts);
    const sig = await signAgentWallet(hed.seller.account, domain, { agentId, owner: SELLER, deadline });
    expect(await sim(hed.seller.account, [agentId, SELLER, deadline, sig])).toBeNull();
  });
});

describe("mirror node: ED25519 accounts (live check)", () => {
  it("evm_address is the long-zero form, so ED25519 accounts cannot be agent wallets", async () => {
    const res = await fetch(`${hed.mirrorUrl}/api/v1/accounts?limit=100&order=desc`);
    const { accounts } = (await res.json()) as { accounts: { account: string; key: { _type: string } | null }[] };
    const ed = accounts.find((a) => a.key?._type === "ED25519");
    expect(ed).toBeDefined();
    const a = await getMirrorAccount(hed.mirrorUrl, ed!.account);
    const num = BigInt(ed!.account.split(".")[2]!);
    expect(BigInt(a!.evmAddress!)).toBe(num);
    expect(canBeAgentWallet(a!)).toBe(false);
  });
});
