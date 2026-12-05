/**
 * bindkit: seller CLI for paidcheck /mint.
 *
 *   npx tsx packages/bindkit/src/cli.ts mint --label <label> --endpoint <https url> --account 0.0.x \
 *     [--context "<what the agent sells>"] [--assets hbar,usdc] [--key-env SELLER_PRIVATE_KEY] [--max-usd 5]
 *
 *   npx tsx packages/bindkit/src/cli.ts delegate --label <label> --account 0.0.x [--key-env VAR] [--days 30]
 *     (re)issues the ERC-8478 payee delegation of a finished mint, e.g. before it expires
 *
 * The key is read from the named environment variable and never leaves this process.
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import type { Hex } from "viem";
import { mint } from "./mint.js";
import { delegate } from "./delegate.js";

const USAGE = `bindkit: get <label>.paidcheck.eth, an ERC-8004 agent and a payee delegation for your x402 endpoint.

  bindkit mint --label <label> --endpoint <your paid https URL> --account 0.0.x
               [--context "<what your agent sells>"] [--assets hbar,usdc] [--max-usd 5] [--key-env SELLER_PRIVATE_KEY]
  bindkit delegate --label <label> --account 0.0.x [--days 30] [--key-env SELLER_PRIVATE_KEY]

  The key of account 0.0.x (ECDSA, with an EVM alias) is read from $SELLER_PRIVATE_KEY and never leaves this machine.
  --assets: what your endpoint is paid in; default: read from its 402 answer.
  The mint is paid in testnet USDC from that account (a free quote first; refused above --max-usd).`;

if (process.argv.includes("--help") || process.argv.includes("-h") || process.argv.length <= 2) {
  console.log(USAGE);
  process.exit(0);
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    api: { type: "string", default: process.env.PAIDCHECK_API ?? "https://api.paidcheck.dev" },
    label: { type: "string" },
    endpoint: { type: "string" },
    context: { type: "string" },
    account: { type: "string" },
    parent: { type: "string", default: `${process.env.PARENT_LABEL ?? "paidcheck"}.eth` },
    "key-env": { type: "string", default: "SELLER_PRIVATE_KEY" },
    "max-usd": { type: "string", default: "5" },
    days: { type: "string", default: "30" },
    assets: { type: "string" },
  },
});

const cmd = positionals[0];
const ok = cmd === "mint" ? values.label && values.endpoint && values.account
  : cmd === "delegate" ? values.label && values.account : false;
if (!ok) {
  console.error(USAGE);
  process.exit(2);
}
const ASSET = { hbar: "0.0.0", usdc: "0.0.429274" } as Record<string, string>;
const assets = values.assets?.split(",").map((a) => ASSET[a.trim().toLowerCase()] ?? a.trim()).filter(Boolean);
if (assets && !assets.every((a) => /^0\.0\.\d+$/.test(a))) {
  console.error("--assets: hbar, usdc or Hedera token ids (0.0.x), comma-separated");
  process.exit(2);
}
const key = process.env[values["key-env"]!]?.trim();
if (!key) {
  console.error(`set ${values["key-env"]} to the seller's ECDSA private key`);
  process.exit(2);
}

const sellerKey = (key.startsWith("0x") ? key : `0x${key}`) as Hex;
const mirrorUrl = process.env.HEDERA_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com";
const hederaRpc = process.env.HEDERA_RPC_URL ?? "https://testnet.hashio.io/api";
// A refusal is an answer for the seller, not a crash: print the reason, not a stack.
process.on("uncaughtException", (e) => { console.error(`bindkit: ${e instanceof Error ? e.message : String(e)}`); process.exit(1); });
process.on("unhandledRejection", (e) => { console.error(`bindkit: ${e instanceof Error ? e.message : String(e)}`); process.exit(1); });
if (cmd === "delegate") {
  await delegate({
    api: values.api!.replace(/\/$/, ""), name: `${values.label}.${values.parent}`, sellerKey, sellerAccountId: values.account!,
    mirrorUrl, hederaRpc, days: Number(values.days),
  });
  process.exit(0);
}

await mint({
  api: values.api!.replace(/\/$/, ""),
  label: values.label!,
  parentName: values.parent!,
  endpoint: values.endpoint!,
  agentContext: values.context?.trim() || `${values.label}: x402 service at ${values.endpoint}`,
  assets,
  sellerKey,
  sellerAccountId: values.account!,
  mirrorUrl,
  hederaRpc,
  maxUsd: values["max-usd"]!,
});
