import { describe, it, expect, afterEach, beforeAll, afterAll } from "vitest";
import { startBridgeServer } from "./server.js";
import { connectBridgeClient } from "./client.js";

// These suites exercise transport lifetime, not access control (bridge-access.test.ts):
// their Node clients send no Origin, which the bridge admits only when allowed.
beforeAll(() => { process.env.HYPERCRAWL_BRIDGE_ALLOW_NO_ORIGIN = "1"; });
afterAll(() => { delete process.env.HYPERCRAWL_BRIDGE_ALLOW_NO_ORIGIN; });

const stops: Array<() => Promise<void>> = [];
afterEach(async () => { while (stops.length) { const s = stops.pop()!; await s(); } });

describe("bridge", () => {
  it("binds to and reports an explicit host", async () => {
    const srv = await startBridgeServer({ port: 0, host: "127.0.0.1", handlers: {} });
    stops.push(srv.stop);
    expect(srv.host).toBe("127.0.0.1");
    const c = await connectBridgeClient(`ws://127.0.0.1:${srv.port}`);
    stops.push(() => c.close());
    await expect(c.request({ type: "ping" })).resolves.toEqual({ pong: true });
  });

  it("client->server ping round-trips", async () => {
    const srv = await startBridgeServer({ port: 0, handlers: {} });
    stops.push(srv.stop);
    const c = await connectBridgeClient(`ws://127.0.0.1:${srv.port}`);
    stops.push(() => c.close());
    const res = await c.request({ type: "ping" });
    expect(res).toEqual({ pong: true });
  });

  it("client->server cookies.pull delegates to the server handler", async () => {
    const srv = await startBridgeServer({
      port: 0,
      handlers: {
        cookiesPull: async (domain) => [{ name: "s", value: "v", domain, path: "/" }],
      },
    });
    stops.push(srv.stop);
    const c = await connectBridgeClient(`ws://127.0.0.1:${srv.port}`);
    stops.push(() => c.close());
    const res = await c.request({ type: "cookies.pull", domain: "x.com" });
    expect(res).toEqual([{ name: "s", value: "v", domain: "x.com", path: "/" }]);
  });

  it("server->client callExtension delegates to the client handler", async () => {
    const srv = await startBridgeServer({ port: 0, handlers: {} });
    stops.push(srv.stop);
    const c = await connectBridgeClient(`ws://127.0.0.1:${srv.port}`, {
      cookiesPull: async (domain) => [{ name: "ext", value: "x", domain, path: "/" }],
    });
    stops.push(() => c.close());
    // give the connection a moment to register on the server side
    await new Promise((r) => setTimeout(r, 30));
    const res = await srv.callExtension({ type: "cookies.pull", domain: "github.com" });
    expect(res).toEqual([{ name: "ext", value: "x", domain: "github.com", path: "/" }]);
  });

  it("degrades gracefully when the port is already in use", async () => {
    const first = await startBridgeServer({ port: 0, handlers: {} });
    stops.push(first.stop);
    // A second instance on the same port must NOT crash the process — the
    // bridge is optional, so it degrades to an unavailable stub instead.
    const second = await startBridgeServer({ port: first.port, handlers: {} });
    stops.push(second.stop);
    expect(second.port).toBe(first.port);
    await expect(second.callExtension({ type: "ping" })).rejects.toThrow(/bridge_unavailable/);
  });

  it("propagates handler errors as bridge errors", async () => {
    const srv = await startBridgeServer({
      port: 0,
      handlers: { cookiesPull: async () => { throw new Error("denied"); } },
    });
    stops.push(srv.stop);
    const c = await connectBridgeClient(`ws://127.0.0.1:${srv.port}`);
    stops.push(() => c.close());
    await expect(c.request({ type: "cookies.pull", domain: "x.com" })).rejects.toThrow(/denied/);
  });
});
