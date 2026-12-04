/**
 * Asks the facilitator which HTS USDC it accepts on hedera:testnet, without moving funds:
 * builds a real signed x402 `exact` payload per candidate asset and calls /verify only.
 * /settle is never called, and the payer may hold no balance at all: the error code tells
 * an unsupported asset apart from a balance problem.
 *
 * Usage: npx tsx scripts/probe-facilitator.ts
 */
import "dotenv/config";
import { PrivateKey } from "@hiero-ledger/sdk";
import { x402Client } from "@x402/core/client";
import { HTTPFacilitatorClient } from "@x402/core/http";
import type { PaymentRequirements } from "@x402/core/types";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { getMirrorAccount } from "@paidcheck/hedera";
import { privateKeyToAccount } from "viem/accounts";

const FACILITATOR = process.env.X402_FACILITATOR_URL?.trim() || "https://api.testnet.blocky402.com";
const CANDIDATES = (process.env.PROBE_ASSETS?.split(",") ?? ["0.0.429274", "0.0.5449"]).map((s) => s.trim());

const payerKey = process.env.SECOND_PRIVATE_KEY!.replace(/^0x/, "");
const payerEvm = privateKeyToAccount(`0x${payerKey}`).address;
const payer = await getMirrorAccount(process.env.HEDERA_MIRROR_URL!, payerEvm);
if (!payer) throw new Error("payer has no Hedera account");
const payTo = process.env.HEDERA_ACCOUNT_ID!;

const facilitator = new HTTPFacilitatorClient({ url: FACILITATOR });
const supported = await facilitator.getSupported();
const kind = supported.kinds.find((k) => k.network === "hedera:testnet" && k.scheme === "exact");
if (!kind) throw new Error("facilitator does not support exact on hedera:testnet");
console.log(`facilitator ${FACILITATOR}: hedera:testnet exact, feePayer ${String(kind.extra?.feePayer)}`);

const signer = createClientHederaSigner(payer.account, PrivateKey.fromStringECDSA(payerKey), { network: "hedera:testnet" });
// The probe pays nothing: allow non-default assets so each candidate reaches /verify.
const client = x402Client.fromConfig({
  schemes: [{ network: "hedera:testnet", client: new ExactHederaScheme(signer) }],
  spendControls: { allowedAssets: true },
});

for (const asset of CANDIDATES) {
  const req: PaymentRequirements = {
    scheme: "exact",
    network: "hedera:testnet",
    asset,
    amount: "1",
    payTo,
    maxTimeoutSeconds: 120,
    extra: { feePayer: kind.extra?.feePayer },
  } as PaymentRequirements;
  const payload = await client.createPaymentPayload({
    x402Version: 2,
    resource: { url: "https://paidcheck.invalid/probe", description: "facilitator probe", mimeType: "application/json" },
    accepts: [req],
  });
  const res = await facilitator.verify(payload, req).catch((e: unknown) => ({ error: String(e) }));
  console.log(`asset ${asset} (payer ${payer.account}, payTo ${payTo}):`, JSON.stringify(res));
}
