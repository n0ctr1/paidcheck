import type { Hex } from "viem";
import { isAddressEqual } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { PrivateKey } from "@hiero-ledger/sdk";
import { x402Client } from "@x402/core/client";
import { decodePaymentResponseHeader } from "@x402/core/http";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { ERC8004_TESTNET, identityRegistryAbi, type Eip712Domain } from "@paidcheck/erc8004";
import { hederaPublicClient, hederaWallet } from "@paidcheck/hedera";
import { assertCanPay, assertEcdsaSeller } from "./preflight.js";
import { signOwnedAccountConsent } from "./consent.js";
import { agentWalletDeadline, signAgentWallet } from "./agentWallet.js";
import { delegate } from "./delegate.js";

export interface MintOptions {
  api: string;
  label: string;
  parentName: string;
  endpoint: string;
  agentContext: string;
  /** Seller's ECDSA key (hex). Never leaves this process. */
  sellerKey: Hex;
  sellerAccountId: string;
  mirrorUrl: string;
  hederaRpc: string;
  /** Refuse to pay more than this (USD). */
  maxUsd: string;
  /** Hedera assets the seller is paid in; undefined = read from the endpoint's 402 answer. */
  assets?: string[];
  recordsChainId?: number;
  log?: (s: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body: body as Record<string, any> };
}

/**
 * The assets the seller's endpoint takes on hedera:testnet to this account, from its live 402
 * answer (header PAYMENT-REQUIRED, or the JSON body). USDC if the endpoint does not answer 402.
 */
async function assetsFrom402(endpoint: string, payTo: string, log: (s: string) => void): Promise<string[]> {
  try {
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(10_000) });
    if (res.status === 402) {
      const h = res.headers.get("payment-required");
      const pr = (h ? JSON.parse(Buffer.from(h, "base64").toString("utf8")) : await res.json()) as { accepts?: { network?: string; asset?: string; payTo?: string }[] };
      const found = [...new Set((pr.accepts ?? []).filter((a) => a.network === "hedera:testnet" && a.payTo === payTo && a.asset).map((a) => a.asset!))];
      if (found.length) return found.slice(0, 4);
      log(`   ${endpoint} answers 402 but with no hedera:testnet entry paid to ${payTo}`);
    } else log(`   ${endpoint} answered ${res.status}, not 402`);
  } catch (e) {
    log(`   could not read ${endpoint}: ${e instanceof Error ? e.message : String(e)}`);
  }
  log("   assuming USDC (0.0.429274); pass --assets hbar,usdc to choose");
  return ["0.0.429274"];
}

const TERMINAL = new Set(["done", "refunded", "expired"]);

async function waitFor(o: MintOptions, id: string, until: (s: string) => boolean, log: (s: string) => void) {
  let job: Record<string, any> = {};
  for (let i = 0; i < 240; i++) {
    job = (await getJson(`${o.api}/mint/${id}`)).body;
    if (until(job.status)) return job;
    if (i % 6 === 5) log(`   ... ${job.status}${job.error ? ` (${job.error})` : ""}`);
    await sleep(5_000);
  }
  throw new Error(`job ${id} stuck in ${job.status}`);
}

/**
 * Seller side of /mint: all signatures are produced here, with the seller's key.
 * 1. preflight: the account must be ECDSA (refused before any request or payment)
 * 2. ENSIP-28 consent signature
 * 3. POST /mint/prepare: free quote, nothing written on chain
 * 4. POST /mint/:id/pay via x402 (USDC on Hedera), capped at maxUsd; settles immediately
 * 5. wait for the paid mint job; if it fails on paidcheck's side the payment is refunded
 * 6. setAgentWallet from the seller's own key (AgentWalletSet EIP-712, 5-minute deadline)
 * 7. wait for the verdict and paidcheck:bound
 * 8. ERC-8478 payee delegation for the 0.0.x payTo, signed after setAgentWallet (delegate.ts)
 */
export async function mint(o: MintOptions) {
  const log = o.log ?? console.log;
  const wallet = privateKeyToAccount(o.sellerKey);
  const name = `${o.label}.${o.parentName}`;

  await assertEcdsaSeller(o.mirrorUrl, o.sellerAccountId, wallet.address);
  log(`1. seller ${o.sellerAccountId} (${wallet.address}) is ECDSA`);

  const assets = o.assets ?? await assetsFrom402(o.endpoint, o.sellerAccountId, log);
  log(`   paid in: ${assets.map((a) => (a === "0.0.0" ? "HBAR" : a === "0.0.429274" ? "USDC" : a)).join(", ")} (payment-preference and one delegation each)`);

  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 365 * 86_400);
  const signature = await signOwnedAccountConsent(wallet, name, expiresAt, o.recordsChainId ?? 11155111);
  log("2. ENSIP-28 consent signed locally");

  const q = await getJson(`${o.api}/mint/prepare`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: o.label, seller: { accountId: o.sellerAccountId, evm: wallet.address },
      agentContext: o.agentContext, endpoint: o.endpoint, assets, consent: { expiresAt: expiresAt.toString(), signature },
    }),
  });
  if (q.status >= 400) throw new Error(`quote refused: ${JSON.stringify(q.body)}`);
  const id = q.body.id as string;
  let job = q.body;

  if (job.status === "quoted") {
    log(`3. job ${id} for ${name}: quote $${job.quote.usd} (valid until ${job.quote.expiresAt})`);
    if (Number(job.quote.usd) > Number(o.maxUsd)) throw new Error(`quote $${job.quote.usd} exceeds --max-usd ${o.maxUsd}; nothing paid`);
    await assertCanPay(o.mirrorUrl, o.sellerAccountId, job.quote.usd);
    const client = x402Client.fromConfig({
      schemes: [{
        network: "hedera:testnet",
        client: new ExactHederaScheme(createClientHederaSigner(o.sellerAccountId, PrivateKey.fromStringECDSA(o.sellerKey.slice(2)), { network: "hedera:testnet" })),
      }],
      spendControls: { maxAmountPerPayment: `$${o.maxUsd}` },
    });
    const res = await wrapFetchWithPayment(fetch, client)(`${o.api}/mint/${id}/pay`, { method: "POST" });
    const body = await res.json().catch(() => ({}));
    const header = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
    const settle = header ? decodePaymentResponseHeader(header) : null;
    if (!res.ok || !settle?.success) throw new Error(`payment failed (HTTP ${res.status}): ${JSON.stringify(body)}`);
    log(`4. paid $${job.quote.usd} USDC: https://hashscan.io/testnet/transaction/${settle.transaction}`);
  } else log(`3-4. job ${id} already ${job.status}`);

  job = await waitFor(o, id, (s) => s === "awaiting_wallet" || s === "finalizing" || TERMINAL.has(s) || s === "refunding", log);
  if (job.status === "refunding") job = await waitFor(o, id, (s) => s === "refunded", log);
  if (job.status === "refunded") {
    log(`   mint failed on paidcheck's side (${job.error}); refunded: ${job.refund?.tx}`);
    return { job };
  }
  log(`5. minted: agent ${job.agentId} is yours, ${name} registered to you`);

  if (job.status === "awaiting_wallet") {
    const hpc = hederaPublicClient(o.hederaRpc);
    const registry = ERC8004_TESTNET.identityRegistry;
    const agentId = BigInt(job.agentId);
    const current = await hpc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [agentId] });
    if (!isAddressEqual(current, wallet.address)) {
      const d = await hpc.readContract({ address: registry, abi: identityRegistryAbi, functionName: "eip712Domain" });
      const domain: Eip712Domain = { name: d[1], version: d[2], chainId: Number(d[3]), verifyingContract: d[4] };
      const deadline = agentWalletDeadline((await hpc.getBlock()).timestamp);
      const sig = await signAgentWallet(wallet, domain, { agentId, owner: wallet.address, deadline });
      const hash = await hederaWallet(o.hederaRpc, wallet).writeContract({
        address: registry, abi: identityRegistryAbi, functionName: "setAgentWallet", args: [agentId, wallet.address, deadline, sig],
      });
      const r = await hpc.waitForTransactionReceipt({ hash, pollingInterval: 2_000, retryCount: 10 });
      if (r.status !== "success") throw new Error(`setAgentWallet reverted: ${hash}`);
      log(`6. setAgentWallet sent by the seller: https://hashscan.io/testnet/transaction/${hash}`);
    } else log("6. agent wallet already set");
    await getJson(`${o.api}/mint/${id}/resume`, { method: "POST" });
  }

  job = await waitFor(o, id, (s) => TERMINAL.has(s), log);
  if (job.status !== "done") throw new Error(`mint ended ${job.status}: ${job.error ?? ""} ${job.refund ? `refund ${job.refund.tx}` : ""}`);
  log(`7. ${name} bound: verdict ${job.verdict.topicId}@${job.verdict.sequence}`);
  log("8. ERC-8478 payee delegation");
  const { file } = await delegate({
    api: o.api, name, sellerKey: o.sellerKey, sellerAccountId: o.sellerAccountId, mirrorUrl: o.mirrorUrl, hederaRpc: o.hederaRpc, log,
  });
  return { job, delegationFile: file };
}
