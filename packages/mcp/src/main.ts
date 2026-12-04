/**
 * paidcheck MCP server over stdio.
 *
 *   PAIDCHECK_PAYER_ACCOUNT_ID=0.0.x PAIDCHECK_PAYER_PRIVATE_KEY=0x... npx tsx packages/mcp/src/main.ts
 *
 * Optional: PAIDCHECK_API (default https://api.paidcheck.dev), PAIDCHECK_MAX_CHECK_USD (cap per
 * /check payment, default 0.01), PAIDCHECK_UNBOUND=allow (default deny).
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PrivateKey } from "@hiero-ledger/sdk";
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { createServer } from "./tools.js";

const account = process.env.PAIDCHECK_PAYER_ACCOUNT_ID?.trim();
const key = process.env.PAIDCHECK_PAYER_PRIVATE_KEY?.trim();
const checkFetch = account && key
  ? wrapFetchWithPayment(fetch, x402Client.fromConfig({
    schemes: [{ network: "hedera:testnet", client: new ExactHederaScheme(createClientHederaSigner(account, PrivateKey.fromStringECDSA(key.replace(/^0x/, "")), { network: "hedera:testnet" })) }],
    spendControls: { maxAmountPerPayment: `$${process.env.PAIDCHECK_MAX_CHECK_USD?.trim() || "0.01"}` },
  }))
  : undefined;

const server = createServer({
  api: process.env.PAIDCHECK_API?.trim() || undefined,
  checkFetch,
  unbound: process.env.PAIDCHECK_UNBOUND === "allow" ? "allow" : "deny",
});
await server.connect(new StdioServerTransport());
