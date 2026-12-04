/**
 * bindkit: seller CLI for paidcheck /mint.
 *
 *   npx tsx packages/bindkit/src/cli.ts mint --label <label> --endpoint <https url> \
 *     --context "<agent-context>" --account 0.0.x [--key-env SELLER_PRIVATE_KEY] [--max-usd 5] [--api https://api.paidcheck.dev]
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
  },
});

const cmd = positionals[0];
const ok = cmd === "mint" ? values.label && values.endpoint && values.context && values.account
  : cmd === "delegate" ? values.label && values.account : false;
if (!ok) {
  console.error("usage: bindkit mint --label <label> --endpoint <url> --context <text> --account 0.0.x [--key-env VAR] [--max-usd N]");
  console.error("       bindkit delegate --label <label> --account 0.0.x [--key-env VAR] [--days 30]");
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
  agentContext: values.context!,
  sellerKey,
  sellerAccountId: values.account!,
  mirrorUrl,
  hederaRpc,
  maxUsd: values["max-usd"]!,
});
