import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { installRequestDrain } from "./request-drain.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("MCP request drain", () => {
  it.each([false, true])("awaits admitted callbacks after disconnect=%s and fences later calls", async (disconnect) => {
    const entered = deferred(), released = deferred(), finished = new EventEmitter();
    const server = new McpServer({ name: "test", version: "1" });
    installRequestDrain(server);
    server.registerTool("wait", {}, async () => {
      entered.resolve(); await released.promise;
      finished.emit("done");
      return { content: [{ type: "text", text: "done" }] };
    });
    const client = new Client({ name: "test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport); await client.connect(clientTransport);
    const result = client.callTool({ name: "wait" }).catch(() => undefined);
    await entered.promise;
    if (disconnect) await client.close();
    let closed = false, completed = false;
    finished.once("done", () => { completed = true; });
    const drain = server.close().then(() => { closed = true; });
    const again = server.close();
    await Promise.resolve(); expect(closed).toBe(false);
    if (!disconnect) {
      const refused = await client.callTool({ name: "wait" }).catch((error) => error);
      expect(refused.message).toContain("shutting down");
    }
    released.resolve(); await Promise.all([drain, again, result]);
    expect(completed).toBe(true); expect(closed).toBe(true);
    await client.close();
  });

  it("drains rejected callbacks and closes only once", async () => {
    const server = new McpServer({ name: "test", version: "1" });
    installRequestDrain(server);
    server.registerTool("reject", {}, async () => { throw new Error("fixture failure"); });
    const client = new Client({ name: "test", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st); await client.connect(ct);
    expect((await client.callTool({ name: "reject" })).isError).toBe(true);
    const first = server.close(); expect(server.close()).toBe(first);
    await first; await client.close();
  });
  it("actual server factory drains a disconnected crawl through its final registry write", async () => {
    const entered = deferred(), released = deferred();
    let recorded = false;
    const browser = new BrowserSessionStore({ open: async () => ({}) as never });
    const server = createServer({ version: "test", tenantId: "tenant-a", browserSessions: browser,
      registry: { recordRequest: async () => { recorded = true; } } as never,
      fetchHtml: async () => { entered.resolve(); await released.promise; return "<p>fixture</p>"; },
    });
    const client = new Client({ name: "test", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st); await client.connect(ct);
    const result = client.callTool({ name: "hypercrawl_crawl", arguments: { url: "https://example.com", format: "html" } }).catch(() => undefined);
    await entered.promise; await client.close();
    let closed = false;
    const drain = server.close().then(() => { closed = true; });
    await Promise.resolve(); expect(closed).toBe(false); expect(recorded).toBe(false);
    released.resolve(); await Promise.all([drain, result]);
    expect(recorded).toBe(true); await browser.dispose();
  });

});
