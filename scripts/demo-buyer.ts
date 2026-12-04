/**
 * End-to-end demo with the buyer SDK: paidcheck's fixture buyer (FIXTURE_BUYER_*) uses
 * withPaidcheck on its x402 client, then tries to pay both fixture services.
 *
 *   npx tsx scripts/demo-buyer.ts [api]
 *
 * Expected: the honest service is checked (paid /check), found bound and paid; the impostor
 * is checked, found mismatch and nothing is signed. All of it is fixture traffic: the buyer
 * is listed in FIXTURE_ACCOUNTS, so its /check payments are tagged fixture, not revenue.
 */
import "dotenv/config";
import { PrivateKey } from "@hiero-ledger/sdk";
import { x402Client } from "@x402/core/client";
import { decodePaymentResponseHeader } from "@x402/core/http";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { withPaidcheck, type Decision } from "@paidcheck/sdk";

const api = (process.argv[2] ?? process.env.PAIDCHECK_API ?? "https://api.paidcheck.dev").replace(/\/$/, "");
const account = process.env.FIXTURE_BUYER_ACCOUNT_ID?.trim();
const key = process.env.FIXTURE_BUYER_PRIVATE_KEY?.trim();
if (!account || !key) throw new Error("run scripts/create-fixture-account.ts buyer <HBAR> FIXTURE_BUYER first");

const client = () => x402Client.fromConfig({
  schemes: [{ network: "hedera:testnet", client: new ExactHederaScheme(createClientHederaSigner(account, PrivateKey.fromStringECDSA(key.replace(/^0x/, "")), { network: "hedera:testnet" })) }],
  spendControls: { maxAmountPerPayment: "$0.01" },
});
const hashscan = (tx: string) => `https://hashscan.io/testnet/transaction/${tx}`;

// /check is paid by its own client, so the guard never checks paidcheck itself.
const checkPayments: string[] = [];
const rawCheckFetch = wrapFetchWithPayment(fetch, client());
const checkFetch = (async (u: RequestInfo | URL, init?: RequestInit) => {
  const res = await rawCheckFetch(u, init);
  const h = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
  if (h) checkPayments.push(decodePaymentResponseHeader(h).transaction);
  return res;
}) as typeof fetch;

const decisions: Decision[] = [];
const pay = wrapFetchWithPayment(fetch, withPaidcheck(client(), { api, checkFetch, onDecision: (d) => decisions.push(d) }));

for (const path of ["/fixtures/weather", "/fixtures/impostor/weather"]) {
  const url = `${api}${path}`;
  const before = checkPayments.length;
  console.log(`\n${url}`);
  try {
    const res = await pay(url);
    const h = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
    const settle = h ? decodePaymentResponseHeader(h) : null;
    console.log(`  HTTP ${res.status}: ${JSON.stringify(await res.json())}`);
    if (settle?.success) console.log(`  paid the seller: ${hashscan(settle.transaction)}`);
  } catch (e) {
    console.log(`  refused: ${e instanceof Error ? e.message : String(e)}`);
  }
  const d = decisions.at(-1);
  if (d) console.log(`  decision: tier ${d.tier}, pay ${d.pay}, outcomes ${JSON.stringify(d.outcomes)}, verdict on HCS ${d.hcsRef}`);
  for (const tx of checkPayments.slice(before)) console.log(`  paid /check: ${hashscan(tx)}`);
}
