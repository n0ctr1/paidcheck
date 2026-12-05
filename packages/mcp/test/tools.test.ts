import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, type ToolOptions } from "../src/tools.js";

async function connect(o: ToolOptions) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(o).connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  return client;
}
const textOf = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);

const report = (outcomes: object) => ({
  resource: "https://seller.example/x402", payTo: "0.0.1", network: "hedera:testnet", tier: "bound", outcomes, checkedAt: new Date().toISOString(), hcsRef: "0.0.2/9",
});

describe("paidcheck MCP", () => {
  it("lists the tools", async () => {
    const c = await connect({});
    expect((await c.listTools()).tools.map((t) => t.name).sort()).toEqual(["check_payee", "get_agent", "list_agents"]);
  });

  it("check_payee pays /check and returns the locally recomputed decision", async () => {
    const sent: unknown[] = [];
    const checkFetch = (async (_u: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ payment: "0.0.7@1.2", reports: [report({ erc8478: "invalid-delegation", hedera: "alias-mismatch", ens: "ens-mismatch" })] }));
    }) as typeof fetch;
    const c = await connect({ api: "https://pc.example", checkFetch });
    const out = textOf(await c.callTool({ name: "check_payee", arguments: { url: "https://seller.example/x402" } }));
    expect(sent).toEqual([{ url: "https://seller.example/x402" }]);
    expect(out.payment).toBe("0.0.7@1.2");
    expect(out.results[0].decision).toMatchObject({ tier: "mismatch", pay: false, hcsRef: "0.0.2/9" });
  });

  it("without a payer it says how to configure one; bad input is an error", async () => {
    const none = await connect({});
    const r = await none.callTool({ name: "check_payee", arguments: { url: "https://seller.example/x402" } });
    expect(r.isError).toBe(true);
    const c = await connect({ checkFetch: (async () => new Response("{}")) as typeof fetch });
    expect((await c.callTool({ name: "check_payee", arguments: { requirement: { payTo: "0.0.1" } } })).isError).toBe(true);
  });

  it("list_agents reads the public state", async () => {
    const fetchFn = (async () => new Response(JSON.stringify({ agents: [{ name: "weather.paidcheck.eth", agentId: "233", seller: "0.0.1", endpoint: "https://e", fixture: true, watch: { state: "bound" } }] }))) as typeof fetch;
    const c = await connect({ fetch: fetchFn });
    expect(textOf(await c.callTool({ name: "list_agents", arguments: {} }))).toEqual([
      { name: "weather.paidcheck.eth", agentId: "233", payTo: "0.0.1", endpoint: "https://e", fixture: true, watch: "bound" },
    ]);
  });
});
