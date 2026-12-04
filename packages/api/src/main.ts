import { serve } from "@hono/node-server";
import { HTTPFacilitatorClient } from "@x402/core/http";
import { createApp } from "./app.js";
import { loadMinterContext } from "./context.js";

const ctx = await loadMinterContext();
const facilitator = new HTTPFacilitatorClient({ url: process.env.X402_FACILITATOR_URL?.trim() || "https://api.testnet.blocky402.com" });
const app = createApp(ctx, { facilitator });
const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port }, () => console.log(`paidcheck api on :${port} (payTo ${ctx.operatorAccountId}, parent ${ctx.parentName})`));
