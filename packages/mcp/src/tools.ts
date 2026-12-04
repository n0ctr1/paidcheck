/**
 * paidcheck MCP tools, for agents that pay over x402:
 *
 * - check_payee: before paying, ask paidcheck whether a payTo belongs to the seller's identity
 *   (ERC-8478 + Hedera profile + ENSIP-25/26/28/31). Paid /check, from the buyer's own Hedera
 *   account; the answer carries the tier recomputed locally and whether to pay.
 * - list_agents: the agents under paidcheck.eth with their watch state (free).
 *
 * The buyer's key stays in this process: the server signs the x402 payment for /check.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { decide, DEFAULT_API, type PaidcheckReport } from "@paidcheck/sdk";

export interface ToolOptions {
  api?: string;
  /** fetch that pays /check (x402-wrapped with the buyer's account); undefined = not configured. */
  checkFetch?: typeof fetch;
  /** Plain fetch for the free endpoints. */
  fetch?: typeof fetch;
  unbound?: "deny" | "allow";
}

const text = (v: unknown, isError = false) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }], isError });

export function createServer(o: ToolOptions): McpServer {
  const api = (o.api ?? DEFAULT_API).replace(/\/$/, "");
  const plain = o.fetch ?? fetch;
  const server = new McpServer({ name: "paidcheck", version: "0.1.0" });

  server.registerTool("check_payee", {
    title: "Check an x402 payee before paying",
    description:
      "Checks whether the payTo of an x402 payment requirement belongs to the seller's public identity "
      + "(ERC-8004 registry, ERC-8478 payee binding, ENS records, Hedera account). Give either `url` (the paid "
      + "resource; paidcheck reads its 402 answer) or `requirement` (one accepts entry) with `resourceUrl`. "
      + "Costs one paid /check from the configured Hedera account. Pay only when `pay` is true: "
      + "bound = pay; mismatch = never pay; not-read = never counts as checked; unbound = buyer policy.",
    inputSchema: {
      url: z.string().url().optional().describe("The x402 resource URL to check"),
      resourceUrl: z.string().url().optional().describe("resource.url of the 402 answer, with requirement"),
      requirement: z.record(z.string(), z.unknown()).optional().describe("One entry of the 402 answer's accepts list"),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async ({ url, resourceUrl, requirement }) => {
    if (!o.checkFetch) return text("check_payee needs a payer: set PAIDCHECK_PAYER_ACCOUNT_ID and PAIDCHECK_PAYER_PRIVATE_KEY (Hedera ECDSA, testnet USDC).", true);
    const body = requirement ? { requirement, resourceUrl } : url ? { url } : null;
    if (!body || (requirement && !resourceUrl)) return text("give url, or requirement with resourceUrl", true);
    const res = await o.checkFetch(`${api}/check`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const out = (await res.json().catch(() => ({}))) as { reports?: PaidcheckReport[]; payment?: string; error?: string };
    if (!res.ok || !out.reports) return text(`paidcheck /check answered ${res.status}: ${out.error ?? "no report"}`, true);
    return text({
      payment: out.payment ?? null,
      results: out.reports.map((r) => ({ decision: decide(r, { unbound: o.unbound }), report: r })),
    });
  });

  server.registerTool("list_agents", {
    title: "Agents with a paidcheck identity",
    description: "Lists the agents under paidcheck.eth: ENS name, ERC-8004 id, Hedera account and whether watch currently finds their payee bound. Free.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async () => {
    const res = await plain(`${api}/public/state`);
    if (!res.ok) return text(`paidcheck answered ${res.status}`, true);
    const s = (await res.json()) as { agents?: { name: string; agentId: string; seller: string; endpoint: string; fixture: boolean; watch?: { state: string } | null }[] };
    return text((Array.isArray(s.agents) ? s.agents : []).map((a) => ({
      name: a.name, agentId: a.agentId, payTo: a.seller, endpoint: a.endpoint, fixture: a.fixture, watch: a.watch?.state ?? null,
    })));
  });

  return server;
}
