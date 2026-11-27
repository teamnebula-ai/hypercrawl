import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { currentProxyWorkload, runWithProxyWorkload, type ProxyWorkload } from "@hypercrawl/core";
import { installRequestDrain } from "./request-drain.js";
import { runWithTenant } from "./tenant-context.js";
import { buildResidentialGate, createProxyRouteJudge } from "./proxy-route.js";

/** OpenRouter is the outside world: fake only its reply. */
function judgeSaying(choice: string, probabilities: Record<string, number>, status = 200) {
  const fetchImpl = (async () => status !== 200
    ? new Response("down", { status })
    : new Response(JSON.stringify({
      id: "d", model: "m", usage: { cost: 0 },
      answers: { proxy_route: { type: "choice", choice, confidence: Math.max(...Object.values(probabilities)), probabilities } },
    }), { status: 200 })) as typeof fetch;
  return createProxyRouteJudge({ apiKey: "k", fetchImpl });
}

const BLOCKED = { url: "https://shop.example/p", directHtml: "<title>Just a moment...</title>", unblockerAvailable: true };

async function reasonAfterGate(gate: (ctx: typeof BLOCKED) => Promise<boolean>, ctx: Partial<typeof BLOCKED> = BLOCKED) {
  return runWithProxyWorkload({ feature: "residential_rung" }, async () => {
    const use = await gate(ctx as typeof BLOCKED);
    return { use, reason: currentProxyWorkload().reason };
  });
}

describe("the JEV gate records why IPRoyal was used", () => {
  const quiet = { tenant: () => "t1", log: () => {} };

  it("jev_protected on a confident protected answer", async () => {
    const gate = buildResidentialGate({ judge: judgeSaying("protected", { regular: 0.02, protected: 0.96, needs_review: 0.02 }), ...quiet })!.gate;
    expect(await reasonAfterGate(gate)).toEqual({ use: true, reason: "jev_protected" });
  });

  it("jev_unavailable when JEV cannot answer", async () => {
    const gate = buildResidentialGate({ judge: judgeSaying("x", {}, 503), ...quiet })!.gate;
    expect(await reasonAfterGate(gate)).toEqual({ use: true, reason: "jev_unavailable" });
  });

  it("no_other_tier when direct returned nothing and no unblocker follows", async () => {
    const gate = buildResidentialGate({ judge: judgeSaying("regular", { regular: 1, protected: 0, needs_review: 0 }), ...quiet })!.gate;
    expect(await reasonAfterGate(gate, { url: BLOCKED.url, unblockerAvailable: false })).toEqual({ use: true, reason: "no_other_tier" });
  });
});

describe("every request carries its tenant and tool", () => {
  it("runWithTenant names the tool", async () => {
    const seen = await runWithTenant("acme", () => currentProxyWorkload(), "hypercrawl_crawl");
    expect(seen).toMatchObject({ tenant: "acme", tool: "hypercrawl_crawl" });
  });

  it("an MCP tool call runs with its tool name", async () => {
    let seen: ProxyWorkload | undefined;
    const server = new McpServer({ name: "test", version: "1" });
    installRequestDrain(server, () => "acme");
    server.registerTool("hypercrawl_acquire", {}, async () => {
      seen = currentProxyWorkload();
      return { content: [{ type: "text", text: "ok" }] };
    });
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b); await client.connect(a);
    await client.callTool({ name: "hypercrawl_acquire" });
    await client.close(); await server.close();
    expect(seen).toMatchObject({ tenant: "acme", tool: "hypercrawl_acquire" });
  });
});
