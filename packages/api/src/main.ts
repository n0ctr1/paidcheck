import { serve } from "@hono/node-server";
import { HTTPFacilitatorClient } from "@x402/core/http";
import { createApp } from "./app.js";
import { loadMinterContext } from "./context.js";
import { ERC8004_TESTNET } from "@paidcheck/erc8004";
import { readFile } from "node:fs/promises";
import { PrivateKey } from "@hiero-ledger/sdk";
import { x402Client } from "@x402/core/client";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { parseEcdsaKey } from "./context.js";
import { probePolicy } from "./probe.js";
import { signSelfDelegations } from "./selfDelegation.js";
import { Economy } from "./economy.js";
import { privateKeyToAccount } from "viem/accounts";
import { HBAR_ASSET } from "@paidcheck/minter";

const ctx = await loadMinterContext();
const facilitator = new HTTPFacilitatorClient({ url: process.env.X402_FACILITATOR_URL?.trim() || "https://api.testnet.blocky402.com" });
const publicBaseUrl = (process.env.PUBLIC_BASE_URL?.trim() || "https://api.paidcheck.dev").replace(/\/$/, "");
const selfAgent = JSON.parse(await readFile("deployments/hedera-testnet.json", "utf8")).self as { agentId: string; name: string } | undefined;
// paidcheck's own payee delegations (selfDelegation.ts); without them its 402 answers still
// carry the agent, and buyers fall back to the Hedera profile (verified-alias).
const self = selfAgent ? {
  ...selfAgent,
  delegations: await signSelfDelegations({
    agentId: selfAgent.agentId, wallet: privateKeyToAccount(parseEcdsaKey(process.env.HEDERA_PRIVATE_KEY!)),
    payTo: ctx.operatorAccountId, endpoint: publicBaseUrl, assets: [ctx.usdcTokenId, HBAR_ASSET],
    mirrorUrl: ctx.mirrorUrl, hederaRpc: process.env.HEDERA_RPC_URL?.trim() || "https://testnet.hashio.io/api",
  }).catch((e) => { console.error(`self delegations: ${e instanceof Error ? e.message : String(e)}`); return undefined; }),
} : undefined;
// Demo fixtures need a finished /mint of FIXTURE_LABEL (default "weather") whose endpoint is
// <public API>/fixtures/weather; its agent id is read from that job, not configured.
const fixtureName = `${process.env.FIXTURE_LABEL?.trim() || "weather"}.${ctx.parentName}`;
const fixtureJob = (await ctx.store.list()).find((j) => j.name === fixtureName && j.status === "done" && j.agentId);
const fixtures = fixtureJob ? {
  network: "hedera:testnet", asset: ctx.usdcTokenId, amount: process.env.FIXTURE_PRICE_ATOMIC?.trim() || "1000",
  // Demo of watch: the fixture seller "moves" its payTo by writing {"sellerPayTo":"0.0.x"} to
  // FIXTURE_STATE_FILE on the server (no HTTP control surface); removing the file restores it.
  sellerPayTo: async () => {
    const raw = await readFile(process.env.FIXTURE_STATE_FILE?.trim() || "data/fixture-state.json", "utf8").catch(() => null);
    const moved = raw ? (JSON.parse(raw) as { sellerPayTo?: string }).sellerPayTo : undefined;
    return moved && /^0\.0\.\d+$/.test(moved) ? moved : fixtureJob.input.seller.accountId;
  },
  impostorPayTo: process.env.FIXTURE_IMPOSTOR_PAYTO?.trim() || "0.0.10399372",
  registry: `eip155:296:${ERC8004_TESTNET.identityRegistry}`, agentId: fixtureJob.agentId!,
  publicBaseUrl,
  delegation: async () => (await ctx.store.get(fixtureJob.id))?.delegation?.value ?? null,
} : undefined;
console.log(fixtures ? `fixtures: ${fixtureName} agent ${fixtures.agentId}` : `fixtures: off (no finished mint of ${fixtureName})`);
// /probe buys from sellers with paidcheck's own account, capped at PROBE_MAX_USD per purchase.
const probeClient = x402Client.fromConfig({
  schemes: [{ network: "hedera:testnet", client: new ExactHederaScheme(createClientHederaSigner(
    ctx.operatorAccountId, PrivateKey.fromStringECDSA(parseEcdsaKey(process.env.HEDERA_PRIVATE_KEY!).slice(2)), { network: "hedera:testnet" },
  )) }],
  // Caps per asset in probePolicy (USDC and HBAR); the stock spend controls take USD on default
  // assets only and would refuse HBAR.
  spendControls: false,
  policies: [probePolicy(ctx.usdcTokenId) as never],
});
// Adaptive behaviour from paidcheck's own balances (economy.ts), read every 5 minutes.
const economy = new Economy(ctx, { file: process.env.ECONOMY_FILE?.trim() || "data/economy.json", baseMarginUsd: ctx.marginUsd });
await economy.tick().catch((e) => console.error(`economy: ${e instanceof Error ? e.message : String(e)}`));
setInterval(() => void economy.tick().catch((e) => console.error(`economy: ${e instanceof Error ? e.message : String(e)}`)), 5 * 60_000);
// The same agent wallet (ERC-8004 agent 232) attests bound payees for PayeeGuard on Tachi.
const attester = privateKeyToAccount(parseEcdsaKey(process.env.HEDERA_PRIVATE_KEY!));
const { app, sweep, watch } = createApp(ctx, { facilitator, fixtures, publicBaseUrl, self, attester, probeClient, economy, boardScan: process.env.BOARD_SCAN !== "off", quotesPerMinute: Number(process.env.QUOTE_RATE_PER_MIN ?? 10) });
// Resume unfinished jobs now, then keep checking (waiting jobs need the seller's setAgentWallet).
await sweep();
setInterval(() => void sweep().catch((e) => console.error("sweep:", e)), 30_000);
// Watch: re-check every issued identity and keep paidcheck:bound honest.
const watchEvery = Number(process.env.WATCH_INTERVAL_SECONDS ?? 20) * 1000;
setInterval(() => void watch.run().catch((e) => console.error("watch:", e)), watchEvery);
const port = Number(process.env.PORT ?? 8787);
// Loopback by default: in production a reverse proxy (Caddy) terminates TLS and sets
// X-Forwarded-For from the real peer, which the per-IP quote limit relies on.
const hostname = process.env.HOST?.trim() || "127.0.0.1";
serve({ fetch: app.fetch, port, hostname }, () =>
  console.log(`paidcheck api on ${hostname}:${port} (payTo ${ctx.operatorAccountId}, parent ${ctx.parentName})`),
);
