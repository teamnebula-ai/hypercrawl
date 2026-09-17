import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createStatelessHttpMcpHandler } from "./http-mcp-handler.js";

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
