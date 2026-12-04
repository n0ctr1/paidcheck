import { serve } from "@hono/node-server";
import { HTTPFacilitatorClient } from "@x402/core/http";
import { createApp } from "./app.js";
import { loadMinterContext } from "./context.js";

const ctx = await loadMinterContext();
const facilitator = new HTTPFacilitatorClient({ url: process.env.X402_FACILITATOR_URL?.trim() || "https://api.testnet.blocky402.com" });
const { app, sweep } = createApp(ctx, { facilitator, quotesPerMinute: Number(process.env.QUOTE_RATE_PER_MIN ?? 10) });
// Resume unfinished jobs now, then keep checking (waiting jobs need the seller's setAgentWallet).
await sweep();
setInterval(() => void sweep().catch((e) => console.error("sweep:", e)), 30_000);
const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port }, () => console.log(`paidcheck api on :${port} (payTo ${ctx.operatorAccountId}, parent ${ctx.parentName})`));
