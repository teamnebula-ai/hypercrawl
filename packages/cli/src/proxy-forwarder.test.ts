import http from "node:http";
import { once } from "node:events";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAuthenticatedProxyForwarder } from "./proxy-forwarder.js";

const servers: http.Server[] = [];

async function listen(server: http.Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP listener");
  return address.port;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

describe("startAuthenticatedProxyForwarder", () => {
  it("survives a broken tunnel socket and accepts another request", async () => {
    const upstream = http.createServer((_request, response) => response.writeHead(204).end());
    upstream.on("connect", (_request, socket) => {
      socket.on("error", () => socket.destroy());
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.on("end", () => socket.end());
    });
    const upstreamPort = await listen(upstream);
    const create = vi.spyOn(http, "createServer");
    const forwarder = await startAuthenticatedProxyForwarder({
      server: `http://127.0.0.1:${upstreamPort}`, username: "user", password: "password",
    });
    const server = create.mock.results[0]!.value as http.Server;
    create.mockRestore();
    const connection = once(server, "connection");
    const local = new URL(forwarder.proxy.server);
    let client: Socket | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const request = http.request({ host: local.hostname, port: local.port, method: "CONNECT", path: "example.com:443" });
        request.on("error", reject);
        request.on("connect", (_response, socket) => {
          client = socket;
          socket.on("error", () => socket.destroy());
          resolve();
        });
        request.end();
      });
      const [socket] = await connection as [Socket];
      expect(() => socket.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))).not.toThrow();
      expect(socket.destroyed).toBe(true);
      const response = await fetch(`${forwarder.proxy.server}/health`);
      expect(response.status).toBe(204);
    } finally {
      client?.destroy();
      await forwarder.close();
    }
  });

  it("adds upstream authentication to HTTPS tunnels", async () => {
    let authorization: string | undefined;
    const upstream = http.createServer();
    upstream.on("connect", (request, socket) => {
      authorization = request.headers["proxy-authorization"];
      socket.end("HTTP/1.1 200 Connection Established\r\n\r\n");
    });
    const upstreamPort = await listen(upstream);
    const forwarder = await startAuthenticatedProxyForwarder({
      server: `http://127.0.0.1:${upstreamPort}`,
      username: "proxy-user",
      password: "proxy-password",
    });

    const local = new URL(forwarder.proxy.server);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = http.request({
        host: local.hostname,
        port: local.port,
        method: "CONNECT",
        path: "example.com:443",
      });
      request.once("connect", (response, socket) => {
        resolve(response.statusCode);
        socket.destroy();
      });
      request.once("error", reject);
      request.end();
    });

    expect(status).toBe(200);
    expect(authorization).toBe(
      `Basic ${Buffer.from("proxy-user:proxy-password").toString("base64")}`,
    );
    expect(forwarder.proxy).toEqual({
      server: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
    });
    await forwarder.close();
  });

  it("adds upstream authentication to plain HTTP requests", async () => {
    let authorization: string | undefined;
    let target: string | undefined;
    const upstream = http.createServer((request, response) => {
      authorization = request.headers["proxy-authorization"];
      target = request.url;
      response.writeHead(204).end();
    });
    const upstreamPort = await listen(upstream);
    const forwarder = await startAuthenticatedProxyForwarder({
      server: `http://127.0.0.1:${upstreamPort}`,
      username: "proxy-user",
      password: "proxy-password",
    });

    const local = new URL(forwarder.proxy.server);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = http.request({
        host: local.hostname,
        port: local.port,
        method: "GET",
        path: "http://example.com/resource",
      });
      request.once("response", (response) => {
        resolve(response.statusCode);
        response.resume();
      });
      request.once("error", reject);
      request.end();
    });

    expect(status).toBe(204);
    expect(target).toBe("http://example.com/resource");
    expect(authorization).toBe(
      `Basic ${Buffer.from("proxy-user:proxy-password").toString("base64")}`,
    );
    await forwarder.close();
  });
});
