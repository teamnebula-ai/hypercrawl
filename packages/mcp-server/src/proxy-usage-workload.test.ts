import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { currentProxyWorkload, type ProxyWorkload } from "@hypercrawl/core";
import { installRequestDrain } from "./request-drain.js";
import { runWithTenant } from "./tenant-context.js";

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
