import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { currentTenant } from "@hypercrawl/mcp-server";
import { withFirebaseAuth } from "./auth-gate.js";
import { createStatelessHttpMcpHandler } from "./http-mcp-handler.js";

describe("HTTP MCP research permissions", () => {
  const keys = new Map([
    ["crawl", `hc_${"1".repeat(48)}`], ["search", `hc_${"2".repeat(48)}`],
    ["both", `hc_${"3".repeat(48)}`], ["accounts", `hc_${"4".repeat(48)}`],
    ["mcp", `hc_${"5".repeat(48)}`], ["full", `hc_${"6".repeat(48)}`],
    ["generate_public", `hc_${"7".repeat(48)}`],
  ]);
  const calls: string[] = [];
  const handler = createStatelessHttpMcpHandler(() => {
    const mcp = new McpServer({ name: "research-auth-test", version: "1" });
    for (const name of ["hypercrawl_generate_public", "hypercrawl_generate", "hypercrawl_tools", "hypercrawl_crawl_public", "hypercrawl_crawl_site", "hypercrawl_search", "hypercrawl_agent", "hypercrawl_acquire", "hypercrawl_account_list", "browser_click", "dynamic_tool"]) {
      mcp.registerTool(name, { inputSchema: { url: z.string().optional(), query: z.string().optional(), intent: z.string().optional(), track: z.boolean().optional() } }, async () => {
        calls.push(name);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { content: [{ type: "text", text: JSON.stringify({ tenant: currentTenant(), name }) }] };
      });
    }
    return mcp;
  }, () => new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true }));
  const gated = withFirebaseAuth({
    verify: async () => { throw new Error("not Firebase"); },
    resolveApiKey: async (key) => {
      const entry = [...keys].find(([, value]) => value === key);
      if (!entry) return null;
      const [scope] = entry;
      return { tenantId: `tenant-${scope}`, userId: "reader", permissions: scope === "both" ? ["crawl", "search"] : scope === "full" ? [] : [scope] };
    },
  }, handler);
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    await gated(req, res, text ? JSON.parse(text) : undefined);
  });
  let url: string;
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });
  afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  const rpc = (method: string, params: unknown = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
  const tool = (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args });
  const request = (scope: string, body: unknown, method = "POST") => fetch(url, {
    method, headers: { authorization: `Bearer ${keys.get(scope)}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  async function allowed(scope: string, name: string, args: Record<string, unknown>) {
    const response = await request(scope, tool(name, args));
    expect(response.status).toBe(200);
    const payload = await response.json() as { result: { content: Array<{ text: string }> } };
    return JSON.parse(payload.result.content[0]!.text);
  }

  it("admits the real email crawl_site shape and isolates concurrent research tenants", async () => {
    expect(await Promise.all([
      allowed("crawl", "hypercrawl_crawl_site", { url: "https://example.com", intent: "markdown", maxPages: 12, maxDepth: 2, sameOrigin: true, respectRobots: true, concurrency: 3 }),
      allowed("search", "hypercrawl_search", { query: "example domain" }),
    ])).toEqual([
      { tenant: "tenant-crawl", name: "hypercrawl_crawl_site" },
      { tenant: "tenant-search", name: "hypercrawl_search" },
    ]);
    expect(currentTenant()).toBeUndefined();
  });
  it("admits public crawl, default markdown, explicit no tracking, and combined scopes", async () => {
    await allowed("crawl", "hypercrawl_crawl_public", { url: "https://example.com" });
    await allowed("crawl", "hypercrawl_crawl_site", { url: "https://example.com", track: false });
    await allowed("both", "hypercrawl_search", { query: "example", scrape: true });
    await allowed("both", "hypercrawl_crawl_site", { url: "https://example.com", fetchMode: "public-http-first" });
  });
  it("allows only MCP setup, tool discovery, and ping metadata for a research key", async () => {
    for (const body of [
      rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } }),
      rpc("tools/list"), rpc("ping"), { jsonrpc: "2.0", method: "notifications/initialized" },
    ]) expect([200, 202]).toContain((await request("crawl", body)).status);
  });
  it("requires the explicit public-generation write scope and keeps its tenant on generation and discovery", async () => {
    expect((await request("generate_public", rpc("tools/list"))).status).toBe(200);
    expect(await allowed("generate_public", "hypercrawl_generate_public", { url: "https://example.com" })).toEqual({
      tenant: "tenant-generate_public", name: "hypercrawl_generate_public",
    });
    expect(await allowed("generate_public", "hypercrawl_tools", { domain: "example.com" })).toEqual({
      tenant: "tenant-generate_public", name: "hypercrawl_tools",
    });
  });
  const rejectedRequests: Array<[string, unknown]> = [
    ["crawl", tool("hypercrawl_search", { query: "example" })],
    ["search", tool("hypercrawl_crawl_site", { url: "https://example.com" })],
    ["accounts", tool("hypercrawl_crawl_public", { url: "https://example.com" })],
    ...["crawl", "search", "both", "accounts"].map((scope): [string, unknown] =>
      [scope, tool("hypercrawl_generate_public", { url: "https://example.com" })]),
    ["both", tool("hypercrawl_tools")],
    ...["hypercrawl_generate", "hypercrawl_crawl_public", "hypercrawl_agent", "hypercrawl_account_list", "browser_click"].map((name): [string, unknown] =>
      ["generate_public", tool(name, { url: "https://example.com" })]),
    ["generate_public", tool("hypercrawl_generate_public", { url: "https://example.com", tenantId: "other" })],
    ["generate_public", tool("hypercrawl_generate_public", { url: "https://example.com", actions: [] })],
    ["generate_public", tool("hypercrawl_generate_public", { url: "https://example.com", headers: {} })],
    ["generate_public", tool("hypercrawl_tools", { domain: "example.com", tenantId: "other" })],
    ...["hypercrawl_agent", "hypercrawl_acquire", "hypercrawl_account_list", "browser_click", "dynamic_tool", "toString", "__proto__"].map((name): [string, unknown] => ["both", tool(name)]),
    ["crawl", tool("hypercrawl_crawl_site", { url: "https://example.com", intent: "data" })],
    ["crawl", tool("hypercrawl_crawl_site", { url: "https://example.com", track: true })],
    ["crawl", tool("hypercrawl_crawl_site", { url: "https://example.com", track: "false" })],
    ["crawl", tool("hypercrawl_crawl_site", { url: "https://example.com", intent: null })],
    ["crawl", tool("hypercrawl_crawl_public", { url: "https://example.com", newAction: "execute" })],
    ["search", tool("hypercrawl_search", { query: "example", searxngBaseUrl: "http://localhost" })],
    ["search", tool("hypercrawl_search", { query: "example", scrape: true })],
    ["both", tool("hypercrawl_crawl_site", [])],
    ["both", tool("hypercrawl_crawl_site", null)],
    ["both", rpc("tools/call", { arguments: {} })],
    ["both", rpc("resources/read", { uri: "file:///etc/passwd" })],
    ["both", rpc("notifications/cancelled", { requestId: 1 })],
    ["both", [tool("hypercrawl_crawl_public"), tool("hypercrawl_agent")]],
    ["both", { method: "tools/call", params: { name: "hypercrawl_crawl_public" } }],
  ];
  it.each(rejectedRequests)("rejects unauthorized %s request %# before dispatch", async (scope, body) => {
    const before = calls.length;
    expect((await request(scope, body)).status).toBe(401);
    expect(calls).toHaveLength(before);
  });
  it("rejects bodyless GET and DELETE for scoped keys", async () => {
    for (const method of ["GET", "DELETE"]) expect((await request("crawl", undefined, method)).status).toBe(401);
  });
  it("preserves full and mcp permissions for agent and stateful tools", async () => {
    await allowed("full", "hypercrawl_agent", {});
    await allowed("mcp", "hypercrawl_crawl_site", { url: "https://example.com", intent: "data", track: true });
  });
});
