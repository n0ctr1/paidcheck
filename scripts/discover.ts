/**
 * Discovery through ENS, end to end. A buyer agent knows one thing: the name paidcheck.eth.
 * Everything else it reads from ENS (Sepolia, ENSv2) and from the MCP server the name points to:
 *
 *   1. paidcheck.eth  agent-endpoint[mcp] (ENSIP-26)  -> the MCP server
 *                     agent-endpoint[web]             -> the /check API
 *   2. MCP list_agents                                 -> the agents under paidcheck.eth
 *   3. <agent>.paidcheck.eth: agent-endpoint[web], the Hedera address record (ENSIP-9/11),
 *      paidcheck:bound, the ENSIP-5 profile          -> what to call and who should be paid
 *   4. pay it with the buyer SDK, which asks /check first and signs only a bound payee
 *
 *   npx tsx scripts/discover.ts [label]      # default: the first bound agent
 *
 * Paying needs FIXTURE_BUYER_* (paidcheck's fixture buyer: its payments are tagged fixture).
 * Without it, the script stops after discovery.
 */
import "dotenv/config";
import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PrivateKey } from "@hiero-ledger/sdk";
import { x402Client } from "@x402/core/client";
import { decodePaymentResponseHeader } from "@x402/core/http";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { resolveAddr, resolveText, registrationOf } from "@paidcheck/ens-v2";
import { withPaidcheck, type Decision } from "@paidcheck/sdk";

const ROOT = "paidcheck.eth";
const HEDERA_TESTNET_COIN = BigInt((0x80000000 | 296) >>> 0); // ENSIP-11: 0x80000000 | chainId
const pc = createPublicClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL) });
const text = (name: string, key: string) => resolveText(pc, name, key);

console.log(`1. ${ROOT} on Sepolia (ENSv2)`);
const mcpUrl = await text(ROOT, "agent-endpoint[mcp]");
const api = await text(ROOT, "agent-endpoint[web]");
if (!mcpUrl || !api) throw new Error(`${ROOT} has no agent-endpoint[mcp] / [web]`);
console.log(`   agent-endpoint[mcp] = ${mcpUrl}\n   agent-endpoint[web] = ${api}`);

console.log(`2. MCP ${mcpUrl}: list_agents`);
const mcp = new Client({ name: "discover", version: "1.0.0" });
await mcp.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
const listed = await mcp.callTool({ name: "list_agents", arguments: {} });
const agents = JSON.parse((listed.content as { text: string }[])[0]!.text) as { name: string; agentId: string; watch: string | null; endpoint: string }[];
await mcp.close();
for (const a of agents) console.log(`   ${a.name}  ERC-8004 #${a.agentId}  watch ${a.watch ?? "-"}`);
const want = process.argv[2];
// Without a name: the first bound agent with a reachable endpoint (".invalid" never resolves,
// RFC 2606; such names are test mints without a live service).
const agent = agents.find((a) => (want ? a.name === `${want}.${ROOT}` || a.name === want
  : a.watch === "bound" && !new URL(a.endpoint).hostname.endsWith(".invalid")));
if (!agent) throw new Error(want ? `no agent ${want}` : "no bound agent");

console.log(`3. ${agent.name}`);
const reg = await registrationOf(pc, agent.name);
const endpoint = await text(agent.name, "agent-endpoint[web]");
const payee = await resolveAddr(pc, agent.name, HEDERA_TESTNET_COIN);
const [bound, description] = await Promise.all([text(agent.name, "paidcheck:bound"), text(agent.name, "description")]);
console.log(`   registered: ${reg.active}, owner ${reg.owner}`);
console.log(`   description: ${description}`);
console.log(`   agent-endpoint[web] = ${endpoint}`);
console.log(`   addr(Hedera testnet) = ${payee}  (the account that should be paid)`);
console.log(`   paidcheck:bound = ${bound || "(empty: watch does not find the payee bound)"}`);
if (!endpoint) throw new Error("no endpoint on the name");

const account = process.env.FIXTURE_BUYER_ACCOUNT_ID?.trim();
const key = process.env.FIXTURE_BUYER_PRIVATE_KEY?.trim();
if (!account || !key) {
  console.log("4. skipped: set FIXTURE_BUYER_ACCOUNT_ID / FIXTURE_BUYER_PRIVATE_KEY to pay");
  process.exit(0);
}
console.log(`4. pay ${endpoint} with the buyer SDK (asks ${api}/check first)`);
const client = () => x402Client.fromConfig({
  schemes: [{ network: "hedera:testnet", client: new ExactHederaScheme(createClientHederaSigner(account, PrivateKey.fromStringECDSA(key.replace(/^0x/, "")), { network: "hedera:testnet" })) }],
  spendControls: { maxAmountPerPayment: "$0.01" },
});
const decisions: Decision[] = [];
const pay = wrapFetchWithPayment(fetch, withPaidcheck(client(), { api, checkFetch: wrapFetchWithPayment(fetch, client()), onDecision: (d) => decisions.push(d) }));
try {
  const res = await pay(endpoint);
  const h = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
  const settle = h ? decodePaymentResponseHeader(h) : null;
  console.log(`   HTTP ${res.status}: ${JSON.stringify(await res.json())}`);
  if (settle?.success) console.log(`   paid: https://hashscan.io/testnet/transaction/${settle.transaction}`);
} catch (e) {
  console.log(`   refused: ${e instanceof Error ? e.message : String(e)}`);
}
const d = decisions.at(-1);
if (d) console.log(`   /check: tier ${d.tier}, pay ${d.pay}, verdict on HCS ${d.hcsRef}`);
process.exit(0);
