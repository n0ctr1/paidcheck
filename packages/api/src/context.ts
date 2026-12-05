import "dotenv/config";
import { createPublicClient, createWalletClient, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { SEPOLIA_ENS_V2, ethRegistryAbi } from "@paidcheck/ens-v2";
import { HEDERA_TESTNET_USDC, getMirrorAccount, hederaPublicClient, hederaWallet } from "@paidcheck/hedera";
import { Hcs, setHcsLockDir } from "@paidcheck/ledger";
import { HtsPayout, JobStore, type MinterContext } from "@paidcheck/minter";
import { readFile } from "node:fs/promises";

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v || v === "0x") throw new Error(`Missing ${name} in .env (see .env.example)`);
  return v;
}

/** Raw 32-byte hex or the DER forms exported by the Hedera portal. */
export function parseEcdsaKey(raw: string): Hex {
  const h = raw.replace(/^0x/i, "").toLowerCase();
  if (/^[0-9a-f]{64}$/.test(h)) return `0x${h}`;
  for (const prefix of ["3030020100300706052b8104000a04220420", "302e0201010420"]) {
    const body = h.startsWith(prefix) ? h.slice(prefix.length, prefix.length + 64) : "";
    if (/^[0-9a-f]{64}$/.test(body)) return `0x${body}`;
  }
  throw new Error("Unrecognized ECDSA private key format");
}

/** Builds the minter context from .env; the children registry and topics are read at startup. */
export async function loadMinterContext(): Promise<MinterContext> {
  // The API and the operator's scripts share data/: one HCS line per key across processes.
  setHcsLockDir(process.env.HCS_LOCK_DIR?.trim() || "data/hcs-locks");
  const sepoliaTransport = http(required("SEPOLIA_RPC_URL"), { retryCount: 5, retryDelay: 500 });
  const sepoliaPc = createPublicClient({ chain: sepolia, transport: sepoliaTransport });
  const sepoliaWallet = createWalletClient({
    chain: sepolia, transport: sepoliaTransport, account: privateKeyToAccount(required("OWNER_PRIVATE_KEY") as Hex),
  });
  const hederaRpc = required("HEDERA_RPC_URL");
  const hederaKey = parseEcdsaKey(required("HEDERA_PRIVATE_KEY"));
  const parentLabel = process.env.PARENT_LABEL?.trim() || "paidcheck";
  const userRegistry = await sepoliaPc.readContract({
    address: SEPOLIA_ENS_V2.ethRegistry, abi: ethRegistryAbi, functionName: "getSubregistry", args: [parentLabel],
  });
  const deployments = JSON.parse(await readFile("deployments/hedera-testnet.json", "utf8"));
  if (!deployments.topics) throw new Error("run npm run ledger:init first");
  const mirrorUrl = required("HEDERA_MIRROR_URL");
  const operatorAccountId = required("HEDERA_ACCOUNT_ID");

  // Payments from paidcheck's own test sellers are fixtures, never revenue: the account of
  // SECOND_PRIVATE_KEY (if set) plus FIXTURE_ACCOUNTS.
  const fixturePayers = new Set((process.env.FIXTURE_ACCOUNTS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  if (process.env.SECOND_PRIVATE_KEY) {
    const acct = await getMirrorAccount(mirrorUrl, privateKeyToAccount(process.env.SECOND_PRIVATE_KEY as Hex).address);
    if (acct) fixturePayers.add(acct.account);
  }

  const hcs = new Hcs(operatorAccountId, hederaKey, mirrorUrl);
  const usdcTokenId = process.env.HEDERA_USDC_TOKEN_ID?.trim() || HEDERA_TESTNET_USDC;
  return {
    sepolia: { name: "sepolia", pc: sepoliaPc, wallet: sepoliaWallet, pollingInterval: 4_000 },
    hedera: {
      name: "hedera", pc: hederaPublicClient(hederaRpc), wallet: hederaWallet(hederaRpc, privateKeyToAccount(hederaKey)),
      pollingInterval: 2_000,
    },
    hcs,
    topics: deployments.topics,
    store: new JobStore(process.env.JOBS_DIR?.trim() || "data/jobs"),
    mirrorUrl,
    operatorAccountId,
    parentName: `${parentLabel}.eth`,
    parentLabel,
    userRegistry,
    marginUsd: process.env.MINT_MARGIN_USD?.trim() || "0.50",
    fixturePayers,
    usdcTokenId,
    payout: new HtsPayout(hcs.client, operatorAccountId, usdcTokenId, mirrorUrl),
    walletDeadlineSeconds: Number(process.env.MINT_WALLET_DEADLINE_SECONDS ?? 86_400),
    retryBaseMs: Number(process.env.MINT_RETRY_BASE_MS ?? 10_000),
    forceFail: process.env.MINT_FORCE_FAIL?.trim() || undefined,
  };
}
