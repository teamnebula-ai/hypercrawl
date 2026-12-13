import { EventEmitter } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { describe, expect, it, vi } from "vitest";
import { BrowserSessionStore } from "../../mcp-server/src/browser-sessions.js";
import { createHttpRequestServerFactory } from "../../mcp-server/src/index.js";
import { currentTenant, runWithTenant } from "../../mcp-server/src/tenant-context.js";
import { createStatelessHttpMcpHandler } from "./http-mcp-handler.js";

describe("createStatelessHttpMcpHandler", () => {
  it("retains a browser session over separate real HTTP requests", async () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("HYPERCRAWL_EVALUATE", "1");
    const store = new BrowserSessionStore({
      open: async () => ({
        drivable: { close: async () => undefined },
        driver: { currentUrl: () => "about:blank", evaluate: async () => 2 },
      }) as never,
    });
    const deps = {
      version: "test",
      get tenantId() { return currentTenant() ?? "local"; },
      registry: {} as never,
      fetchHtml: async () => "",
    };
    const handler = createStatelessHttpMcpHandler(
      createHttpRequestServerFactory(deps, store),
      () => new StreamableHTTPServerTransport({ sessionIdGenerator: undefined }),
    );
    const http = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        void runWithTenant("tenant-a", () => handler(req, res, body));
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("HTTP server has no port");
    const endpoint = `http://127.0.0.1:${address.port}`;
    const invoke = async (id: number, name: string, args: Record<string, unknown>) => {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      });
      expect(response.ok).toBe(true);
      const raw = await response.text();
      const line = raw.split("\n").find((part) => part.startsWith("data: "));
      return JSON.parse(line?.slice(6) ?? raw).result as { content: Array<{ text: string }> };
    };
    try {
      const opened = await invoke(1, "hypercrawl_browser_open", {});
      const sessionId = JSON.parse(opened.content[0]!.text).sessionId as string;
      const listed = await invoke(2, "hypercrawl_browser_list", {});
      expect(listed.content[0]!.text).toContain(sessionId);
      const evaluated = await invoke(3, "hypercrawl_browser_evaluate", { sessionId, script: "1 + 1" });
      expect(evaluated.content[0]!.text).toBe("2");
      await invoke(4, "hypercrawl_browser_close", { sessionId });
    } finally {
      await new Promise<void>((resolve, reject) => http.close((error) => error ? reject(error) : resolve()));
      await store.closeAll();
      vi.unstubAllEnvs();
    }
  });

  it("builds and closes a separate protocol server for every HTTP request", async () => {
    const servers: Array<{ connect: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = [];
    const transports: Array<{
      handleRequest: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    const handler = createStatelessHttpMcpHandler(
      () => {
        const server = {
          connect: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
        };
        servers.push(server);
        return server;
      },
      () => {
        const transport = {
          start: vi.fn(async () => undefined),
          send: vi.fn(async () => undefined),
          handleRequest: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
        };
        transports.push(transport);
        return transport;
      },
    );

    const firstResponse = new EventEmitter();
    const secondResponse = new EventEmitter();
    await handler({} as never, firstResponse as never, { id: 1 });
    await handler({} as never, secondResponse as never, { id: 2 });

    expect(servers).toHaveLength(2);
    expect(transports).toHaveLength(2);
    expect(servers[0]?.connect).toHaveBeenCalledWith(transports[0]);
    expect(servers[1]?.connect).toHaveBeenCalledWith(transports[1]);
    expect(transports[0]?.handleRequest).toHaveBeenCalledWith(
      expect.anything(),
      firstResponse,
      { id: 1 },
    );
    expect(transports[1]?.handleRequest).toHaveBeenCalledWith(
      expect.anything(),
      secondResponse,
      { id: 2 },
    );

    firstResponse.emit("close");
    secondResponse.emit("close");
    await Promise.resolve();

    expect(transports[0]?.close).toHaveBeenCalledOnce();
    expect(transports[1]?.close).toHaveBeenCalledOnce();
    expect(servers[0]?.close).toHaveBeenCalledOnce();
    expect(servers[1]?.close).toHaveBeenCalledOnce();
  });

  it("closes the request server and transport when request handling fails", async () => {
    const server = {
      connect: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const transport = {
      start: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
      handleRequest: vi.fn(async () => {
        throw new Error("request failed");
      }),
      close: vi.fn(async () => undefined),
    };
    const response = new EventEmitter();
    const handler = createStatelessHttpMcpHandler(
      () => server,
      () => transport,
    );

    await expect(
      handler({} as never, response as never, { id: 1 }),
    ).rejects.toThrow("request failed");

    expect(transport.close).toHaveBeenCalledOnce();
    expect(server.close).toHaveBeenCalledOnce();
    response.emit("close");
    expect(transport.close).toHaveBeenCalledOnce();
    expect(server.close).toHaveBeenCalledOnce();
  });
});

describe("createStatelessHttpMcpHandler standing streams", () => {
  // A stateless server has no session to push into, so a held-open GET /mcp
  // stream only keeps the host billed. The MCP spec lets the server answer 405,
  // and the SDK client then stops opening the stream.
  for (const method of ["GET", "DELETE"]) {
    it(`answers ${method} /mcp with 405 without building a server`, async () => {
      const createServer = vi.fn();
      const createTransport = vi.fn();
      const handler = createStatelessHttpMcpHandler(createServer as never, createTransport as never);
      const headers: Record<string, string> = {};
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        setHeader: (name: string, value: string) => { headers[name.toLowerCase()] = value; },
        end: vi.fn(),
      });
      await handler({ method, headers: {} } as never, res as never, undefined);
      expect(res.statusCode).toBe(405);
      expect(headers.allow).toBe("POST");
      expect(res.end).toHaveBeenCalledOnce();
      expect(createServer).not.toHaveBeenCalled();
      expect(createTransport).not.toHaveBeenCalled();
    });
  }
});
