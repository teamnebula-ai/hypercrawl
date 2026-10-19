import { EventEmitter } from "node:events";
import { createServer as createHttpServer, request } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createHttpRequestServerFactory } from "@hypercrawl/mcp-server";
import { BrowserSessionStore } from "../../mcp-server/src/browser-sessions.js";
import { createStatelessHttpMcpHandler } from "./http-mcp-handler.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
function fixture() {
  const server = { connect: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
  const transport = { start: vi.fn(async () => undefined), send: vi.fn(async () => undefined),
    handleRequest: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
  const handler = createStatelessHttpMcpHandler(() => server, () => transport);
  return { server, transport, handler, res: new EventEmitter() };
}

describe("HTTP process drain", () => {
  it("awaits response-close cleanup and fences new requests", async () => {
    const f = fixture(), entered = deferred(), released = deferred();
    f.transport.handleRequest.mockImplementation(async () => { entered.resolve(); await released.promise; });
    const handled = f.handler({} as never, f.res as never, {});
    await entered.promise; f.res.emit("close");
    let drained = false;
    const stopped = f.handler.stopAndWait(); expect(f.handler.stopAndWait()).toBe(stopped);
    const observed = stopped.then(() => { drained = true; });
    await Promise.resolve(); expect(drained).toBe(false);
    await expect(f.handler({} as never, new EventEmitter() as never, {})).rejects.toThrow("shutting down");
    released.resolve(); await Promise.all([handled, observed]);
    expect(f.server.close).toHaveBeenCalledOnce(); expect(f.transport.close).toHaveBeenCalledOnce();
  });

  it("waits for connect before cleanup and skips handling a closed response", async () => {
    const f = fixture(), entered = deferred(), released = deferred();
    f.server.connect.mockImplementation(async () => { entered.resolve(); await released.promise; });
    const handled = f.handler({} as never, f.res as never, {});
    await entered.promise; f.res.emit("close");
    expect(f.server.close).not.toHaveBeenCalled();
    released.resolve(); await handled; await f.handler.stopAndWait();
    expect(f.transport.handleRequest).not.toHaveBeenCalled(); expect(f.server.close).toHaveBeenCalledOnce();
  });

  it.each(["factory", "connect"])("closes created resources after %s failure", async (failure) => {
    const f = fixture();
    if (failure === "connect") f.server.connect.mockRejectedValue(new Error("connection failed"));
    const handler = failure === "factory" ? createStatelessHttpMcpHandler(() => f.server, () => { throw new Error("factory failed"); }) : f.handler;
    await expect(handler({} as never, f.res as never, {})).rejects.toThrow("failed");
    expect(f.server.close).toHaveBeenCalledOnce(); await handler.stopAndWait();
  });

  it("retains cleanup errors after the request has left the active set", async () => {
    const f = fixture(); f.server.close.mockRejectedValue(new Error("dispose failed"));
    await expect(f.handler({} as never, f.res as never, {})).rejects.toThrow("cleanup failed");
    expect(f.transport.close).toHaveBeenCalledOnce();
    await expect(f.handler.stopAndWait()).rejects.toThrow("drain failed");
  });

  it.each([
    { json: false, disconnect: true }, { json: true, disconnect: true },
    { json: false, disconnect: false }, { json: true, disconnect: false },
  ])("drains actual HTTP crawl json=$json disconnect=$disconnect", async ({ json, disconnect }) => {
    const entered = deferred(), released = deferred(), disconnected = deferred();
    let recorded = false;
    const store = new BrowserSessionStore({ open: async () => ({}) as never });
    const handler = createStatelessHttpMcpHandler(createHttpRequestServerFactory({
      version: "test", tenantId: "tenant-a", registry: { recordRequest: async () => { recorded = true; } } as never,
      fetchHtml: async () => { entered.resolve(); await released.promise; return "<p>fixture</p>"; },
    }, store), () => new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: json }));
    const http = createHttpServer((req, res) => {
      const chunks: Buffer[] = []; req.on("data", (chunk) => chunks.push(chunk));
      res.once("close", disconnected.resolve);
      req.on("end", () => { void handler(req, res, JSON.parse(Buffer.concat(chunks).toString())).catch(() => undefined); });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const address = http.address(); if (!address || typeof address === "string") throw new Error("no port");
    const client = request({ hostname: "127.0.0.1", port: address.port, method: "POST", path: "/mcp",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" } });
    client.on("error", () => undefined);
    client.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "hypercrawl_crawl", arguments: { url: "https://example.com", format: "html" },
    } }));
    try {
      await entered.promise;
      if (disconnect) { client.destroy(); await disconnected.promise; }
      let stopped = false; const drain = handler.stopAndWait().then(() => { stopped = true; });
      await Promise.resolve(); expect(stopped).toBe(false); expect(recorded).toBe(false);
      released.resolve(); await drain; expect(recorded).toBe(true);
    } finally {
      released.resolve(); client.destroy(); await handler.stopAndWait(); await store.dispose();
      await new Promise<void>((resolve, reject) => http.close((error) => error ? reject(error) : resolve()));
    }
  });
});
