/**
 * Orders a paid /probe from paidcheck's fixture buyer (FIXTURE_BUYER_*): paidcheck buys once
 * from the seller with its own account and reports P1-P4.
 *
 *   npx tsx scripts/probe.ts <x402 resource url> [api] [--unbound]
 *
 * The buyer is listed in FIXTURE_ACCOUNTS, so its payment is tagged fixture, not revenue.
 */
import "dotenv/config";
import { PrivateKey } from "@hiero-ledger/sdk";
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

const target = process.argv[2];
const api = (process.argv.slice(3).find((a) => !a.startsWith("--")) ?? process.env.PAIDCHECK_API ?? "https://api.paidcheck.dev").replace(/\/$/, "");
const account = process.env.FIXTURE_BUYER_ACCOUNT_ID?.trim();
const key = process.env.FIXTURE_BUYER_PRIVATE_KEY?.trim();
if (!target) throw new Error("usage: scripts/probe.ts <x402 resource url> [api]");
if (!account || !key) throw new Error("FIXTURE_BUYER_ACCOUNT_ID and FIXTURE_BUYER_PRIVATE_KEY are required");

const pay = wrapFetchWithPayment(fetch, x402Client.fromConfig({
  schemes: [{ network: "hedera:testnet", client: new ExactHederaScheme(createClientHederaSigner(account, PrivateKey.fromStringECDSA(key.replace(/^0x/, "")), { network: "hedera:testnet" })) }],
  spendControls: { maxAmountPerPayment: "$0.2" },
}));
const extra = process.argv.includes("--unbound") ? "&unbound=allow" : "";
const res = await pay(`${api}/probe?url=${encodeURIComponent(target)}${extra}`, { method: "POST" });
console.log(`HTTP ${res.status}`);
console.log(JSON.stringify(await res.json(), null, 2));
