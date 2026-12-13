import { once } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import { startBridgeServer } from "./server.js";
import { connectBridgeClient } from "./client.js";

// These suites exercise transport lifetime, not access control (bridge-access.test.ts):
// their Node clients send no Origin, which the bridge admits only when allowed.
beforeAll(() => { process.env.HYPERCRAWL_BRIDGE_ALLOW_NO_ORIGIN = "1"; });
afterAll(() => { delete process.env.HYPERCRAWL_BRIDGE_ALLOW_NO_ORIGIN; });

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); vi.restoreAllMocks(); });
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function peer(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await once(ws, "open");
  cleanup.push(async () => { if (ws.readyState !== ws.CLOSED) { const closed = once(ws, "close"); ws.terminate(); await closed; } });
  return ws;
}

describe("bridge lifetime", () => {
  it("settles pending extension calls and clears their timer before stop resolves", async () => {
    const srv = await startBridgeServer({ port: 0, handlers: {} }), ws = await peer(srv.port);
    cleanup.push(srv.stop);
    const sent = once(ws, "message"), timers = vi.spyOn(globalThis, "setTimeout"), cleared = vi.spyOn(globalThis, "clearTimeout");
    let settled = false;
    const call = srv.callExtension({ type: "ping" }, 150).catch((e) => { settled = true; return e; });
    const timer = timers.mock.results.at(-1)!.value;
    await sent;
    await srv.stop();
    try { expect(settled).toBe(true); expect(cleared).toHaveBeenCalledWith(timer); }
    finally { await call; }
  });

  it("drains a server handler before stop resolves", async () => {
    const entered = deferred(), gate = deferred();
    const srv = await startBridgeServer({ port: 0, handlers: { ping: async () => { entered.resolve(); await gate.promise; } } });
    cleanup.push(srv.stop);
    const ws = await peer(srv.port);
    ws.send(JSON.stringify({ id: "server-drain", type: "ping" }));
    await entered.promise;
    let settled = false;
    const stopped = srv.stop().then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 30));
    try { expect(settled).toBe(false); } finally { gate.resolve(); await stopped; }
  });

  it("settles pending client calls and clears their timer before close resolves", async () => {
    const entered = deferred(), gate = deferred();
    const srv = await startBridgeServer({ port: 0, handlers: { ping: async () => { entered.resolve(); await gate.promise; } } });
    cleanup.push(srv.stop);
    const client = await connectBridgeClient(`ws://127.0.0.1:${srv.port}`);
    const timers = vi.spyOn(globalThis, "setTimeout"), cleared = vi.spyOn(globalThis, "clearTimeout");
    let settled = false;
    const call = client.request({ type: "ping" }, 150).catch((e) => { settled = true; return e; });
    const timer = timers.mock.results.at(-1)!.value;
    await entered.promise;
    await client.close();
    try { expect(settled).toBe(true); expect(cleared).toHaveBeenCalledWith(timer); }
    finally { gate.resolve(); await call; }
  });

  it("drains a client handler before close resolves", async () => {
    const entered = deferred(), gate = deferred();
    const srv = await startBridgeServer({ port: 0, handlers: {} }); cleanup.push(srv.stop);
    const client = await connectBridgeClient(`ws://127.0.0.1:${srv.port}`, { ping: async () => { entered.resolve(); await gate.promise; } });
    const call = srv.callExtension({ type: "ping" }, 150).catch(() => {});
    await entered.promise;
    let settled = false;
    const closed = client.close().then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 30));
    try { expect(settled).toBe(false); } finally { gate.resolve(); await closed; await call; }
  });

  it("supports localhost and IPv4 loopback, with idle, terminal, idempotent cleanup", async () => {
    const address = vi.spyOn(WebSocketServer.prototype, "address");
    const srv = await startBridgeServer({ port: 0, handlers: {} }); cleanup.push(srv.stop);
    expect(address.mock.results.at(-1)!.value).toMatchObject({ address: "127.0.0.1" });
    for (const host of ["localhost", "127.0.0.1"]) {
      const client = await connectBridgeClient(`ws://${host}:${srv.port}`);
      expect(await client.request({ type: "ping" })).toEqual({ pong: true });
      const closed = client.close(); expect(client.close()).toBe(closed); await closed; await client.close();
      await expect(client.request({ type: "ping" })).rejects.toThrow(/closed/);
    }
    const stopped = srv.stop(); expect(srv.stop()).toBe(stopped); await stopped; await srv.stop();
    await expect(srv.callExtension({ type: "ping" })).rejects.toThrow(/stopped/);
  });

  it("keeps replacement and late responses scoped to their owning socket", async () => {
    const srv = await startBridgeServer({ port: 0, handlers: {} }); cleanup.push(srv.stop);
    const old = await peer(srv.port), oldSent = once(old, "message");
    const oldCall = srv.callExtension({ type: "ping" }).catch((e) => e);
    await oldSent;
    let retired!: WebSocket;
    const close = vi.spyOn(WebSocket.prototype, "close").mockImplementation(function (this: WebSocket) { retired = this; });
    const next = await peer(srv.port); close.mockRestore();
    expect(await oldCall).toMatchObject({ message: expect.stringContaining("replaced") });
    const nextSent = once(next, "message");
    let settled = false;
    const nextCall = srv.callExtension({ type: "ping" }).then((value) => { settled = true; return value; });
    const [raw] = await nextSent, id = JSON.parse(String(raw)).id;
    const received = once(retired, "message");
    old.send(JSON.stringify({ id, ok: true, result: "wrong peer" })); await received;
    expect(settled).toBe(false);
    const disconnected = once(retired, "close"); old.terminate(); await disconnected;
    expect(settled).toBe(false);
    next.send(JSON.stringify({ id, ok: true, result: "owning peer" }));
    expect(await nextCall).toBe("owning peer");
  });

  it("rejects the disconnected socket's calls without waiting for the deadline", async () => {
    const srv = await startBridgeServer({ port: 0, handlers: {} }); cleanup.push(srv.stop);
    const ws = await peer(srv.port), sent = once(ws, "message");
    const call = srv.callExtension({ type: "ping" }).catch((e) => e); await sent; ws.terminate();
    expect(await call).toMatchObject({ message: expect.stringContaining("disconnected") });
  });

  it.each(["server", "client"])("rejects invalid %s deadlines without allocating timers", async (side) => {
    const srv = await startBridgeServer({ port: 0, handlers: {} }); cleanup.push(srv.stop);
    const client = await connectBridgeClient(`ws://127.0.0.1:${srv.port}`); cleanup.push(client.close);
    const timers = vi.spyOn(globalThis, "setTimeout");
    const request = side === "server" ? srv.callExtension : client.request;
    for (const timeout of [0, -1, 1.5, NaN, Infinity, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
      await expect(request({ type: "ping" }, timeout)).rejects.toThrow(/positive safe integer/);
    }
    expect(timers).not.toHaveBeenCalled();
    expect(await request({ type: "ping" }, 2_147_483_647)).toEqual({ pong: true });
    expect(timers).toHaveBeenCalledWith(expect.any(Function), 2_147_483_647);
  });

  it.each(["server sync", "server async", "client sync", "client async"])("settles %s send failures and clears timers", async (mode) => {
    const srv = await startBridgeServer({ port: 0, handlers: {} }); cleanup.push(srv.stop);
    const client = await connectBridgeClient(`ws://127.0.0.1:${srv.port}`); cleanup.push(client.close);
    const failure = new Error("send failed"), timers = vi.spyOn(globalThis, "setTimeout"), cleared = vi.spyOn(globalThis, "clearTimeout");
    vi.spyOn(WebSocket.prototype, "send").mockImplementation((_data, optionsOrCallback) => {
      if (mode.endsWith(" sync")) throw failure;
      queueMicrotask(() => (optionsOrCallback as (error: Error) => void)(failure));
    });
    const call = mode.startsWith("server") ? srv.callExtension({ type: "ping" }) : client.request({ type: "ping" });
    const timer = timers.mock.results.at(-1)!.value;
    await expect(call).rejects.toBe(failure);
    expect(cleared).toHaveBeenCalledWith(timer);
  });

  it.each(["server sync", "server async", "client sync", "client async"])("handles %s reply send failure without leaking handler rejections", async (mode) => {
    const srv = await startBridgeServer({ port: 0, handlers: { ping: () => { throw new Error("handler rejected"); } } }); cleanup.push(srv.stop);
    const client = await connectBridgeClient(`ws://127.0.0.1:${srv.port}`, { ping: () => Promise.reject(new Error("handler rejected")) }); cleanup.push(client.close);
    const original = WebSocket.prototype.send as (this: WebSocket, data: Parameters<WebSocket["send"]>[0], cb: (error?: Error) => void) => void;
    vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data, optionsOrCallback) {
      if (JSON.parse(String(data)).ok === false) {
        if (mode.endsWith(" sync")) throw new Error("reply failed");
        queueMicrotask(() => (optionsOrCallback as (error: Error) => void)(new Error("reply failed")));
        return;
      }
      return original.call(this, data, optionsOrCallback as (error?: Error) => void);
    });
    const call = mode.startsWith("server") ? client.request({ type: "ping" }) : srv.callExtension({ type: "ping" });
    await expect(call).rejects.toThrow(/disconnected/);
    await tick();
  });
});
