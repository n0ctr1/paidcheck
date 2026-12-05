import { describe, expect, it } from "vitest";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createServer } from "../src/tools.js";

const fakeApi = (async (input: RequestInfo | URL) => {
  const path = new URL(String(input)).pathname;
  if (path === "/public/state") return Response.json({ agents: [{ name: "weather.paidcheck.eth", agentId: "233", seller: "0.0.11721904", endpoint: "https://x", fixture: true, watch: { state: "bound" } }] });
  if (path === "/agents/weather.paidcheck.eth") return Response.json({ name: "weather.paidcheck.eth", agentId: "233" });
  return new Response("{}", { status: 404 });
}) as typeof fetch;

/** One JSON-RPC call through a fresh stateless server, as the /mcp route does. */
async function rpc(method: string, params: unknown, id = 1) {
  const server = createServer({ remote: true, api: "http://in-process", fetch: fakeApi });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  const res = await transport.handleRequest(new Request("http://h/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  }));
  await server.close();
  return res.json() as Promise<{ result: any }>;
}

describe("remote MCP (stateless, free tools)", () => {
  it("initializes and lists the tools", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.result.serverInfo.name).toBe("paidcheck");
    const tools = await rpc("tools/list", {});
    expect(tools.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(["check_payee", "get_agent", "list_agents"]);
  });

  it("free tools read the API; check_payee explains how to pay instead of paying", async () => {
    const agents = await rpc("tools/call", { name: "list_agents", arguments: {} });
    expect(JSON.parse(agents.result.content[0].text)[0].watch).toBe("bound");
    const one = await rpc("tools/call", { name: "get_agent", arguments: { name: "weather" } });
    expect(JSON.parse(one.result.content[0].text).agentId).toBe("233");
    const check = await rpc("tools/call", { name: "check_payee", arguments: { url: "https://api.paidcheck.dev/fixtures/weather" } });
    expect(JSON.parse(check.result.content[0].text).how).toContain("/check");
  });
});
