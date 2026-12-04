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
import { assertEcdsaSeller } from "./preflight.js";
import { signOwnedAccountConsent } from "./consent.js";
import { agentWalletDeadline, signAgentWallet } from "./agentWallet.js";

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
 * Seller side of /mint: all signatures are produced here, with the seller's key.
 * 1. preflight: the account must be ECDSA (refused before any payment)
 * 2. ENSIP-28 consent signature
 * 3. POST /mint/prepare, wait until prepared (free)
 * 4. setAgentWallet from the seller's own key (AgentWalletSet EIP-712, 5-minute deadline)
 * 5. paid POST /mint/:id/finalize via x402 (USDC on Hedera), capped at maxUsd
 */
export async function mint(o: MintOptions) {
  const log = o.log ?? console.log;
  const wallet = privateKeyToAccount(o.sellerKey);
  const name = `${o.label}.${o.parentName}`;

  await assertEcdsaSeller(o.mirrorUrl, o.sellerAccountId, wallet.address);
  log(`1. seller ${o.sellerAccountId} (${wallet.address}) is ECDSA`);

  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 365 * 86_400);
  const signature = await signOwnedAccountConsent(wallet, name, expiresAt, o.recordsChainId ?? 11155111);
  log("2. ENSIP-28 consent signed locally");

  const prep = await getJson(`${o.api}/mint/prepare`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: o.label, seller: { accountId: o.sellerAccountId, evm: wallet.address },
      agentContext: o.agentContext, endpoint: o.endpoint, consent: { expiresAt: expiresAt.toString(), signature },
    }),
  });
  if (prep.status >= 400) throw new Error(`prepare refused: ${JSON.stringify(prep.body)}`);
  const id = prep.body.id as string;
  log(`3. job ${id} for ${name}: preparing`);
  let job = prep.body;
  for (let i = 0; job.status === "preparing"; i++) {
    if (i > 200) throw new Error("prepare did not finish in time");
    await sleep(5_000);
    job = (await getJson(`${o.api}/mint/${id}`)).body;
    if (job.status === "preparing" && job.error && i % 6 === 5) {
      log(`   prepare error "${job.error}", asking the API to resume`);
      await getJson(`${o.api}/mint/${id}/resume`, { method: "POST" });
    }
  }
  log(`   prepared: agent ${job.agentId}, quote $${job.quote?.usd}`);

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
    log(`4. setAgentWallet sent by the seller: https://hashscan.io/testnet/transaction/${hash}`);
  } else log("4. agent wallet already set");

  if (Number(job.quote.usd) > Number(o.maxUsd)) throw new Error(`quote $${job.quote.usd} exceeds --max-usd ${o.maxUsd}; nothing paid`);
  const client = x402Client.fromConfig({
    schemes: [{
      network: "hedera:testnet",
      client: new ExactHederaScheme(createClientHederaSigner(o.sellerAccountId, PrivateKey.fromStringECDSA(o.sellerKey.slice(2)), { network: "hedera:testnet" })),
    }],
    spendControls: { maxAmountPerPayment: `$${o.maxUsd}` },
  });
  const payFetch = wrapFetchWithPayment(fetch, client);
  const res = await payFetch(`${o.api}/mint/${id}/finalize`, { method: "POST" });
  const body = await res.json().catch(() => ({}));
  const header = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
  const settle = header ? decodePaymentResponseHeader(header) : null;
  if (!res.ok || !settle?.success) throw new Error(`finalize failed (HTTP ${res.status}): ${JSON.stringify(body)}`);
  log(`5. paid $${job.quote.usd} USDC, settled in ${settle.transaction}; ${name} bound: ${JSON.stringify(body.verdict)}`);
  return { job: body, settle };
}
