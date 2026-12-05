/**
 * Deploys the Tachi signet part of paidcheck (Bitcoin signet, through Tachi's EVM):
 *   1. TestUSD, a test ERC-20 minted by the buyer agent (no value; Tachi contracts hold no
 *      native BTC yet),
 *   2. PayeeGuard: the buyer agent's wallet, which pays only payees with a PayeeAttestation
 *      from paidcheck's agent wallet (ERC-8004 agent 232 on Hedera testnet), under a daily
 *      limit,
 *   3. mints test USD into the guard.
 *   npx tsx scripts/tachi-deploy.ts
 * Needs TACHI_PRIVATE_KEY (the buyer agent's Tachi key, holding VTXOs for gas) and
 * HEDERA_PRIVATE_KEY (only to derive the attester's address; nothing is signed with it here).
 * Idempotent: addresses are kept in deployments/tachi-signet.json and reused.
 */
import "dotenv/config";
import { readFile, writeFile } from "node:fs/promises";
import { decodeFunctionResult, encodeDeployData, encodeFunctionData, formatUnits, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Tachi, addressUrl, compile, txUrl } from "@paidcheck/tachi";
import { parseEcdsaKey } from "../packages/api/src/context.js";

const FILE = "deployments/tachi-signet.json";
const DAILY_LIMIT = 5_000_000n; // 5 tUSD a day
const FUND = 20_000_000n; // 20 tUSD into the guard

const tachi = new Tachi(parseEcdsaKey(process.env.TACHI_PRIVATE_KEY!));
const attester = privateKeyToAccount(parseEcdsaKey(process.env.HEDERA_PRIVATE_KEY!)).address;
const c = compile();
type Dep = { chainId: string; buyerAgent: Hex; attester: Hex; token?: Hex; guard?: Hex; dailyLimit: string; txs: Record<string, string> };
const dep: Dep = await readFile(FILE, "utf8").then((t) => JSON.parse(t) as Dep).catch(() => ({ chainId: "1413695561", buyerAgent: tachi.address, attester, dailyLimit: DAILY_LIMIT.toString(), txs: {} }));
const save = () => writeFile(FILE, JSON.stringify(dep, null, 2) + "\n");
console.log(`buyer agent ${tachi.address}, ${await tachi.balanceSats()} sats for gas; attester ${attester}`);

async function step(name: string, run: () => Promise<{ hash: string; receipt: { status: number; contract_address?: string } }>) {
  if (dep.txs[name]) return;
  const { hash, receipt } = await run();
  if (receipt.status !== 1) throw new Error(`${name} failed: ${txUrl(hash)}`);
  dep.txs[name] = hash;
  await save();
  console.log(`${name}: ${txUrl(hash)}`);
  return receipt;
}

const r1 = await step("deployToken", () => tachi.deploy(c.TestUSD.bytecode));
if (r1) { dep.token = r1.contract_address as Hex; await save(); }
const r2 = await step("deployGuard", () => tachi.deploy(encodeDeployData({ abi: c.PayeeGuard.abi, bytecode: c.PayeeGuard.bytecode, args: [dep.token!, attester, DAILY_LIMIT] })));
if (r2) { dep.guard = r2.contract_address as Hex; await save(); }
await step("fundGuard", () => tachi.call(dep.token!, encodeFunctionData({ abi: c.TestUSD.abi, functionName: "mint", args: [dep.guard!, FUND] })));

const bal = await tachi.read(dep.token!, encodeFunctionData({ abi: c.TestUSD.abi, functionName: "balanceOf", args: [dep.guard!] }));
const att = await tachi.read(dep.guard!, encodeFunctionData({ abi: c.PayeeGuard.abi, functionName: "attester" }));
console.log(`token ${addressUrl(dep.token!)}\nguard ${addressUrl(dep.guard!)}`);
console.log(`guard holds ${formatUnits(decodeFunctionResult({ abi: c.TestUSD.abi, functionName: "balanceOf", data: bal.return_data as Hex }) as bigint, 6)} tUSD; attester ${decodeFunctionResult({ abi: c.PayeeGuard.abi, functionName: "attester", data: att.return_data as Hex })}`);
