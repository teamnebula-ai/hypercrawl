import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { currentTenant } from "@hypercrawl/mcp-server";
import { withFirebaseAuth } from "./auth-gate.js";
import { createStatelessHttpMcpHandler } from "./http-mcp-handler.js";
import { requestTenantEnv } from "./request-tenant-env.js";

// Exercise real HTTP + SDK transports, including asynchronous overlapping tool calls.
describe("HTTP MCP account authentication", () => {
  const a = `hc_${"a".repeat(48)}`;
  const b = `hc_${"b".repeat(48)}`;
  const revoked = new Set<string>();
  const handler = createStatelessHttpMcpHandler(() => {
    const mcp = new McpServer({ name: "account-test", version: "1.0.0" });
    mcp.registerTool("identity", { inputSchema: {} }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { content: [{ type: "text", text: JSON.stringify({
        tenant: currentTenant(),
        adapterTenant: requestTenantEnv({ HYPERCRAWL_TENANT_ID: "service" }).HYPERCRAWL_TENANT_ID,
      }) }] };
    });
    return mcp;
  }, () => new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true }));
  const gated = withFirebaseAuth({
    verify: async (token) => {
      if (token !== "firebase-mapped" && token !== "firebase-unmapped") throw new Error("invalid");
      return { uid: token };
    },
    resolveUserTenant: async (uid) => uid === "firebase-mapped" ? "firebase-tenant" : null,
    resolveApiKey: async (key) => {
      if (revoked.has(key)) return null;
      if (key === a || key === b) return { tenantId: key === a ? "tenant-a" : "tenant-b", userId: "user", permissions: [] };
      if (key === `hc_${"c".repeat(48)}`) return { tenantId: "scoped", userId: "user", permissions: ["crawl"] };
      if (key === `hc_${"d".repeat(48)}`) return { tenantId: "mcp-scoped", userId: "user", permissions: ["mcp"] };
      return null;
    },
  }, handler);
  const http = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      await gated(req, res, JSON.parse(body));
    } catch {
      res.writeHead(500).end();
    }
  });
  let url: string;
  beforeAll(async () => {
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  });
  afterAll(async () => { await new Promise<void>((resolve) => http.close(() => resolve())); });
  const request = (authorization: string, method = "tools/call", params: unknown = { name: "identity", arguments: {} }) => fetch(url, {
    method: "POST", headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  async function identity(key: string) {
    const response = await request(`Bearer ${key}`);
    expect(response.status).toBe(200);
    const payload = await response.json() as { result: { content: Array<{ text: string }> } };
    return JSON.parse(payload.result.content[0]!.text);
  }
  it("initializes and lists tools using a personal key", async () => {
    expect((await request(`Bearer ${a}`, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } })).status).toBe(200);
    const response = await request(`Bearer ${a}`, "tools/list", {});
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain('"identity"');
  });
  it("isolates two overlapping callers and their CLI adapters", async () => {
    expect(await Promise.all([identity(a), identity(b)])).toEqual([
      { tenant: "tenant-a", adapterTenant: "tenant-a" }, { tenant: "tenant-b", adapterTenant: "tenant-b" },
    ]);
    expect(currentTenant()).toBeUndefined();
  });
  it("rejects missing, malformed, unknown, revoked and insufficiently scoped keys", async () => {
    revoked.add(b);
    for (const auth of ["", "Basic abc", "Bearer hc_bad", `Bearer hc_${"e".repeat(48)}`, `Bearer ${b}`, `Bearer hc_${"c".repeat(48)}`]) {
      expect((await request(auth)).status).toBe(401);
    }
    expect(await identity(`hc_${"d".repeat(48)}`)).toEqual({ tenant: "mcp-scoped", adapterTenant: "mcp-scoped" });
  });
  it("requires the verified Firebase user to have a server-side tenant mapping", async () => {
    expect((await request("Bearer firebase-unmapped")).status).toBe(401);
    expect(await identity("firebase-mapped")).toEqual({ tenant: "firebase-tenant", adapterTenant: "firebase-tenant" });
  });
});
