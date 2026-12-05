/**
 * The Tachi end-to-end flow: a buyer agent on Bitcoin signet (Tachi EVM) pays sellers only
 * through its PayeeGuard, and only with a PayeeAttestation from paidcheck's /check.
 *
 *   npx tsx scripts/tachi-demo.ts [api]
 *
 * 1. The agent buys /check (x402 on Hedera, paid by paidcheck's fixture buyer, so the payment
 *    is tagged fixture) for the honest seller and for the impostor.
 * 2. Honest seller: bound, with an attestation for its agent wallet. The agent first tries to
 *    pay more than its daily limit (the guard rejects it: OverDailyLimit), then pays 1 tUSD
 *    (the guard pays it: Paid).
 * 3. Impostor: mismatch, no attestation. A tricked agent sends the payment anyway, to the
 *    impostor's address with the only attestation it has: the guard rejects it (UnboundPayee).
 * Every attempt is a transaction on Tachi signet, rejected ones included (status 0), so the
 * explorer shows the allowed and the rejected actions. Needs TACHI_PRIVATE_KEY (the agent's
 * Tachi key; deployments/tachi-signet.json from scripts/tachi-deploy.ts) and FIXTURE_BUYER_*.
 */
import "dotenv/config";
import { readFile } from "node:fs/promises";
import { PrivateKey } from "@hiero-ledger/sdk";
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { decodeErrorResult, decodeFunctionResult, encodeFunctionData, formatUnits, getAddress, parseSignature, type Hex } from "viem";
import { Tachi, attesterOf, compile, txUrl, type PayeeAttestation } from "@paidcheck/tachi";
import { parseEcdsaKey } from "../packages/api/src/context.js";

const api = (process.argv[2] ?? process.env.PAIDCHECK_API ?? "https://api.paidcheck.dev").replace(/\/$/, "");
const dep = JSON.parse(await readFile("deployments/tachi-signet.json", "utf8")) as { guard: Hex; token: Hex; attester: Hex };
const tachi = new Tachi(parseEcdsaKey(process.env.TACHI_PRIVATE_KEY!));
const { PayeeGuard, TestUSD } = compile();
const account = process.env.FIXTURE_BUYER_ACCOUNT_ID!.trim();
const paidFetch = wrapFetchWithPayment(fetch, x402Client.fromConfig({
  schemes: [{ network: "hedera:testnet", client: new ExactHederaScheme(createClientHederaSigner(account, PrivateKey.fromStringECDSA(process.env.FIXTURE_BUYER_PRIVATE_KEY!.trim().replace(/^0x/, "")), { network: "hedera:testnet" })) }],
  spendControls: { maxAmountPerPayment: "$0.01" },
}));

type Report = { tier: string; payTo: string; outcomes: Record<string, string>; identity: { agentWallet: string | null }; hedera?: { evmAddress?: string | null }; attestation?: PayeeAttestation };
async function check(url: string): Promise<Report> {
  const res = await paidFetch(`${api}/check`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url }) });
  if (!res.ok) throw new Error(`/check HTTP ${res.status}: ${await res.text()}`);
  const { reports } = (await res.json()) as { reports: Report[] };
  return reports[0];
}

const balance = async (who: Hex) => formatUnits(decodeFunctionResult({ abi: TestUSD.abi, functionName: "balanceOf", data: (await tachi.read(dep.token, encodeFunctionData({ abi: TestUSD.abi, functionName: "balanceOf", args: [who] }))).return_data as Hex }) as bigint, 6);

/** Simulates first (to name the guard's answer), then sends: a rejection is on chain too. */
async function pay(label: string, payee: Hex, amount: bigint, a: PayeeAttestation) {
  const { v, r, s } = parseSignature(a.signature);
  const data = encodeFunctionData({ abi: PayeeGuard.abi, functionName: "pay", args: [payee, amount, a.resource, a.evidence, BigInt(a.validUntil), Number(v), r, s] });
  const sim = await tachi.read(dep.guard, data, tachi.address);
  let answer = "Paid";
  if (sim.status !== 1) {
    try {
      const e = decodeErrorResult({ abi: PayeeGuard.abi, data: sim.return_data as Hex });
      answer = `${e.errorName}(${(e.args ?? []).map(String).join(", ")})`;
    } catch { answer = `reverted (${sim.return_data})`; }
  }
  const { hash, receipt } = await tachi.call(dep.guard, data);
  console.log(`  ${label}: ${formatUnits(amount, 6)} tUSD to ${payee}`);
  console.log(`    guard: ${receipt.status === 1 ? "ALLOWED" : "REJECTED"} ${answer}  ${txUrl(hash)}`);
}

console.log(`agent ${tachi.address}, guard ${dep.guard} holds ${await balance(dep.guard)} tUSD, attester ${dep.attester}`);

console.log(`\nhonest seller ${api}/fixtures/weather`);
const honest = await check(`${api}/fixtures/weather`);
console.log(`  /check: ${honest.tier} ${JSON.stringify(honest.outcomes)}`);
if (!honest.attestation) throw new Error("no attestation for a bound report");
const signer = await attesterOf(honest.attestation);
console.log(`  attestation for ${honest.attestation.payee}, signed by ${signer} (${getAddress(signer) === getAddress(dep.attester) ? "paidcheck's agent wallet" : "UNKNOWN"}), until ${new Date(Number(honest.attestation.validUntil) * 1000).toISOString()}`);
const seller = honest.attestation.payee;
const before = await balance(seller);
await pay("over the daily limit", seller, 6_000_000n, honest.attestation);
await pay("within the limit", seller, 1_000_000n, honest.attestation);
console.log(`  seller balance ${before} -> ${await balance(seller)} tUSD`);

console.log(`\nimpostor ${api}/fixtures/impostor/weather`);
const impostor = await check(`${api}/fixtures/impostor/weather`);
console.log(`  /check: ${impostor.tier} ${JSON.stringify(impostor.outcomes)}, attestation: ${impostor.attestation ? "yes" : "none"}`);
const mirror = (await (await fetch(`https://testnet.mirrornode.hedera.com/api/v1/accounts/${impostor.payTo}`)).json()) as { evm_address: Hex };
const impostorAddress = getAddress(impostor.hedera?.evmAddress ?? mirror.evm_address);
await pay("tricked agent pays the impostor anyway", impostorAddress, 1_000_000n, impostor.attestation ?? honest.attestation);
console.log(`\nguard holds ${await balance(dep.guard)} tUSD`);
