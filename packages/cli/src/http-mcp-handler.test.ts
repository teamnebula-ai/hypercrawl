import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createStatelessHttpMcpHandler, withMcpUserTenant } from "./http-mcp-handler.js";

describe("createStatelessHttpMcpHandler", () => {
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

describe("withMcpUserTenant", () => {
  const SERVICE = "svc:shared-token";

  function setup(tenants: Record<string, string>) {
    const store = new AsyncLocalStorage<string>();
    const seen: Array<{ uid?: string; tenant?: string }> = [];
    const resolveUserTenant = vi.fn(async (uid: string) => tenants[uid] ?? null);
    const handler = withMcpUserTenant(
      async (_req, _res, _body, uid) => {
        await Promise.resolve();
        seen.push({ uid, tenant: store.getStore() });
      },
      {
        resolveUserTenant,
        runWithTenant: (tenantId, fn) => store.run(tenantId, fn),
        serviceUid: SERVICE,
      },
    );
    const response = () => ({ statusCode: 200, setHeader: vi.fn(), end: vi.fn() });
    return { handler, seen, resolveUserTenant, response };
  }

  it("runs a Firebase user's request under that user's active tenant", async () => {
    const { handler, seen, response } = setup({ "user-a": "tenant-a" });

    await handler({} as never, response() as never, {}, "user-a");

    expect(seen).toEqual([{ uid: "user-a", tenant: "tenant-a" }]);
  });

  it("answers 403 for a Firebase user with no active tenant", async () => {
    const { handler, seen, response } = setup({});
    const res = response();

    await handler({} as never, res as never, {}, "user-without-tenant");

    expect(seen).toEqual([]);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.end.mock.calls[0]![0] as string).error.code).toBe(-32003);
  });

  it("keeps the process tenant for the shared service token and the loopback bypass", async () => {
    const { handler, seen, resolveUserTenant, response } = setup({});

    await handler({} as never, response() as never, {}, SERVICE);
    await handler({} as never, response() as never, {}, undefined);

    expect(resolveUserTenant).not.toHaveBeenCalled();
    expect(seen).toEqual([
      { uid: SERVICE, tenant: undefined },
      { uid: undefined, tenant: undefined },
    ]);
  });
});
