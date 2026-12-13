import { once } from "node:events";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { startBridgeServer, bridgeUpgradeAllowed, type BridgeAccessOptions } from "./server.js";
import { connectBridgeClient } from "./client.js";

const EXT = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const OTHER_EXT = "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba";
const stops: Array<() => Promise<unknown>> = [];
afterEach(async () => { while (stops.length) await stops.pop()!(); });

async function server(access: BridgeAccessOptions) {
  const srv = await startBridgeServer({ port: 0, host: "127.0.0.1", handlers: {}, access: { token: "", extensionIds: [], allowNoOrigin: false, ...access } });
  stops.push(srv.stop);
  return srv;
}

/** Resolves "open" or the HTTP status the upgrade was refused with. */
async function attempt(port: number, opts: { origin?: string; headers?: Record<string, string>; query?: string } = {}): Promise<"open" | number> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/${opts.query ?? ""}`, {
    ...(opts.origin ? { origin: opts.origin } : {}),
    ...(opts.headers ? { headers: opts.headers } : {}),
  });
  return new Promise((resolve) => {
    ws.once("open", () => { ws.terminate(); resolve("open"); });
    ws.once("unexpected-response", (_req, res) => { resolve(res.statusCode ?? 0); ws.terminate(); });
    ws.once("error", () => resolve(0));
  });
}

describe("bridge WebSocket access", () => {
  it("accepts chrome-extension origins and refuses web pages and missing Origin by default", async () => {
    const srv = await server({});
    expect(await attempt(srv.port, { origin: EXT })).toBe("open");
    expect(await attempt(srv.port, { origin: "https://evil.example" })).toBe(401);
    expect(await attempt(srv.port, { origin: "http://localhost:3000" })).toBe(401);
    expect(await attempt(srv.port, { origin: "null" })).toBe(401);
    expect(await attempt(srv.port, { origin: "moz-extension://abc" })).toBe(401);
    expect(await attempt(srv.port)).toBe(401);
  });

  it("pins extension ids when HYPERCRAWL_EXTENSION_IDS is set", async () => {
    const srv = await server({ extensionIds: ["abcdefghijklmnopabcdefghijklmnop"] });
    expect(await attempt(srv.port, { origin: EXT })).toBe("open");
    expect(await attempt(srv.port, { origin: OTHER_EXT })).toBe(401);
  });

  it("admits Origin-less CLI clients only when explicitly allowed", async () => {
    const srv = await server({ allowNoOrigin: true });
    expect(await attempt(srv.port)).toBe("open");
    expect(await attempt(srv.port, { origin: "https://evil.example" })).toBe(401);
  });

  it("requires the pairing token from every client when one is configured", async () => {
    const srv = await server({ token: "s3cret-pairing" });
    expect(await attempt(srv.port, { origin: EXT })).toBe(401);
    expect(await attempt(srv.port, { origin: EXT, query: "?token=wrong" })).toBe(401);
    expect(await attempt(srv.port, { origin: EXT, query: "?token=s3cret-pairing" })).toBe("open");
    // A token does not let a web page in.
    expect(await attempt(srv.port, { origin: "https://evil.example", query: "?token=s3cret-pairing" })).toBe(401);
    // Node clients with the token need no Origin.
    expect(await attempt(srv.port, { headers: { authorization: "Bearer s3cret-pairing" } })).toBe("open");
    const client = await connectBridgeClient(`ws://127.0.0.1:${srv.port}`, {}, { token: "s3cret-pairing" });
    stops.push(client.close);
    await expect(srv.callExtension({ type: "ping" })).resolves.toEqual({ pong: true });
  });

  it("decides from headers alone", () => {
    const base = { token: "", extensionIds: [] as string[], allowNoOrigin: false };
    const req = (headers: Record<string, string>, url = "/") => ({ headers, url }) as never;
    expect(bridgeUpgradeAllowed(req({ origin: EXT }), base)).toBe(true);
    expect(bridgeUpgradeAllowed(req({}), base)).toBe(false);
    expect(bridgeUpgradeAllowed(req({ origin: "chrome-extension://" }), base)).toBe(false);
    expect(bridgeUpgradeAllowed(req({ origin: `${EXT}/evil` }), base)).toBe(false);
  });

  it("keeps a connected extension working end to end", async () => {
    const srv = await server({});
    const ext = new WebSocket(`ws://127.0.0.1:${srv.port}`, { origin: EXT });
    await once(ext, "open");
    stops.push(async () => ext.terminate());
    ext.on("message", (raw) => {
      const req = JSON.parse(String(raw)) as { id: string };
      ext.send(JSON.stringify({ id: req.id, ok: true, result: { pong: "ext" } }));
    });
    await expect(srv.callExtension({ type: "ping" })).resolves.toEqual({ pong: "ext" });
  });
});
