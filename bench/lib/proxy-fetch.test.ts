/**
 * The capture tool's outbound-proxy fetch, against an in-process target and an
 * in-process CONNECT proxy on 127.0.0.1 (no external network).
 */
import * as http from "node:http";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { proxyFetch } from "./proxy-fetch.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}
function track(server: http.Server, sockets: Set<net.Socket>): void {
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  closers.push(() => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }));
}

async function target(): Promise<number> {
  const server = http.createServer((req, res) => {
    if (req.url === "/start") { res.writeHead(302, { location: "/final" }); res.end(); return; }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`hello ${req.headers["user-agent"]} ${req.headers["sec-fetch-mode"] ?? ""}`);
  });
  track(server, new Set());
  return listen(server);
}

interface ProxyLog { connects: string[]; auth: Array<string | undefined> }
async function proxy(opts: { requireAuth?: string } = {}): Promise<{ port: number; log: ProxyLog }> {
  const log: ProxyLog = { connects: [], auth: [] };
  const server = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  const sockets = new Set<net.Socket>();
  server.on("connect", (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    sockets.add(client);
    log.connects.push(req.url ?? "");
    const auth = req.headers["proxy-authorization"];
    log.auth.push(auth);
    if (opts.requireAuth && auth !== opts.requireAuth) {
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n");
      return;
    }
    const [host, port] = (req.url ?? "").split(":");
    const upstream = net.connect(Number(port), host!, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  track(server, sockets);
  return { port: await listen(server), log };
}

describe("proxyFetch", () => {
  it("tunnels through an HTTP CONNECT proxy with credentials, follows redirects and re-checks each hop", async () => {
    const t = await target();
    const p = await proxy({ requireAuth: `Basic ${Buffer.from("user:pa ss").toString("base64")}` });
    const checked: string[] = [];
    const r = await proxyFetch(`http://127.0.0.1:${t}/start`, {
      proxy: `http://user:pa%20ss@127.0.0.1:${p.port}`,
      userAgent: "UA-X",
      headers: { "sec-fetch-mode": "navigate" },
      timeoutMs: 5000,
      checkUrl: async (u) => { checked.push(u.pathname); },
    });
    expect(r.status).toBe(200);
    expect(r.body).toBe("hello UA-X navigate");
    expect(r.finalUrl).toBe(`http://127.0.0.1:${t}/final`);
    expect(r.headers.find(([k]) => k === "content-type")?.[1]).toBe("text/html");
    expect(p.log.connects).toEqual([`127.0.0.1:${t}`, `127.0.0.1:${t}`]);
    expect(checked).toEqual(["/start", "/final"]);
  });

  it("fails with the proxy status and never leaks the proxy password", async () => {
    const t = await target();
    const p = await proxy({ requireAuth: "Basic nope" });
    const err = await proxyFetch(`http://127.0.0.1:${t}/final`, {
      proxy: `http://user:secretpw@127.0.0.1:${p.port}`,
      userAgent: "UA",
      timeoutMs: 5000,
      checkUrl: async () => {},
    }).then(() => null, (e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toMatch(/407/);
    expect(err!.message).not.toContain("secretpw");
  });

  it("refuses a URL the egress check rejects before dialling the proxy", async () => {
    const p = await proxy();
    await expect(proxyFetch("http://10.0.0.1/x", {
      proxy: `http://127.0.0.1:${p.port}`, userAgent: "UA", timeoutMs: 2000,
      checkUrl: async () => { throw new Error("egress refused"); },
    })).rejects.toThrow(/egress refused/);
    expect(p.log.connects).toEqual([]);
  });

  it("only supports http(s) proxies", async () => {
    await expect(proxyFetch("http://x.test/", { proxy: "socks5://127.0.0.1:1", userAgent: "UA", timeoutMs: 1000, checkUrl: async () => {} })).rejects.toThrow(/http/);
  });
});
