/**
 * Plain HTTP GET through an outbound HTTP(S) proxy, for the capture tool's second
 * vantage (`BENCH_CAPTURE_PROXY` / `--proxy`). Node only, no dependencies.
 *
 * Every request is tunnelled with CONNECT (plain-http targets included), so the
 * proxy only ever sees the target host:port. Redirects are followed by hand (at
 * most 5) and every hop is passed to `checkUrl` first (the capture passes the
 * product's egress check, so a redirect to a private address is refused before
 * the proxy is asked to dial it). Error messages name the proxy by host:port and
 * never carry its credentials.
 */
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
import * as zlib from "node:zlib";
import type { Readable } from "node:stream";

export interface ProxyFetchOptions {
  proxy: string;
  userAgent: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  /** Called with each hop before it is requested; throw to refuse. */
  checkUrl: (url: URL) => Promise<void>;
  maxRedirects?: number;
  maxBytes?: number;
}

export interface ProxyFetchResult {
  status: number;
  finalUrl: string;
  headers: Array<[string, string]>;
  body: string;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function proxyWhere(p: URL): string {
  return `${p.hostname}:${p.port || (p.protocol === "https:" ? "443" : "80")}`;
}

/** Open a CONNECT tunnel to host:port through the proxy. */
function tunnel(proxy: URL, host: string, port: number, deadline: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const auth = proxy.username
      ? { "proxy-authorization": `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}` }
      : {};
    const send = proxy.protocol === "https:" ? https.request : http.request;
    const req = send({
      host: proxy.hostname,
      port: Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80),
      method: "CONNECT",
      path: `${host}:${port}`,
      headers: { host: `${host}:${port}`, ...auth },
      timeout: Math.max(1, deadline - Date.now()),
    });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`proxy ${proxyWhere(proxy)} refused CONNECT ${host}:${port}: HTTP ${res.statusCode}`));
        return;
      }
      resolve(socket);
    });
    req.on("timeout", () => req.destroy(new Error(`proxy ${proxyWhere(proxy)}: timed out`)));
    req.on("error", (e) => reject(new Error(`proxy ${proxyWhere(proxy)}: ${e.message.replaceAll(proxy.password || "\u0000", "***")}`)));
    req.end();
  });
}

function decode(res: http.IncomingMessage): Readable {
  const enc = String(res.headers["content-encoding"] ?? "").toLowerCase().trim();
  if (enc === "gzip" || enc === "x-gzip") return res.pipe(zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH }));
  if (enc === "deflate") return res.pipe(zlib.createInflate({ finishFlush: zlib.constants.Z_SYNC_FLUSH }));
  if (enc === "br") return res.pipe(zlib.createBrotliDecompress());
  return res;
}

async function exchange(proxy: URL, url: URL, headers: Record<string, string>, deadline: number, maxBytes: number): Promise<{ status: number; headers: Array<[string, string]>; body: string; location?: string }> {
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  const raw = await tunnel(proxy, url.hostname, port, deadline);
  const socket: net.Socket = url.protocol === "https:"
    ? tls.connect({ socket: raw, servername: net.isIP(url.hostname) ? undefined : url.hostname, ALPNProtocols: ["http/1.1"] })
    : raw;
  return await new Promise((resolve, reject) => {
    const req = http.request({
      createConnection: () => socket,
      host: url.hostname,
      port,
      method: "GET",
      path: `${url.pathname}${url.search}`,
      headers: { host: url.host, "accept-encoding": "gzip, deflate, br", connection: "close", ...headers },
      timeout: Math.max(1, deadline - Date.now()),
    });
    req.on("timeout", () => req.destroy(new Error(`timed out fetching ${url.host}`)));
    req.on("error", (e) => { socket.destroy(); reject(e); });
    req.on("response", (res) => {
      const out: Array<[string, string]> = [];
      for (let i = 0; i < res.rawHeaders.length; i += 2) out.push([res.rawHeaders[i]!.toLowerCase(), res.rawHeaders[i + 1]!]);
      const status = res.statusCode ?? 0;
      const location = typeof res.headers.location === "string" ? res.headers.location : undefined;
      if (REDIRECTS.has(status) && location) { res.resume(); socket.destroy(); resolve({ status, headers: out, body: "", location }); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      const stream = decode(res);
      stream.on("data", (c: Buffer) => { if (size < maxBytes) { chunks.push(c); size += c.length; } });
      stream.on("end", () => { socket.destroy(); resolve({ status, headers: out, body: Buffer.concat(chunks).subarray(0, maxBytes).toString("utf8") }); });
      stream.on("error", (e) => { socket.destroy(); reject(e); });
    });
    req.end();
  });
}

export async function proxyFetch(target: string, opts: ProxyFetchOptions): Promise<ProxyFetchResult> {
  const proxy = new URL(opts.proxy);
  if (proxy.protocol !== "http:" && proxy.protocol !== "https:") {
    throw new Error(`only http:// and https:// proxies are supported for capture (got ${proxy.protocol.replace(":", "")})`);
  }
  const deadline = Date.now() + opts.timeoutMs;
  const headers: Record<string, string> = { "user-agent": opts.userAgent, ...(opts.headers ?? {}) };
  const maxRedirects = opts.maxRedirects ?? 5;
  let url = new URL(target);
  for (let hop = 0; ; hop++) {
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`refusing ${url.protocol} URL`);
    await opts.checkUrl(url);
    const r = await exchange(proxy, url, headers, deadline, opts.maxBytes ?? 8 * 1024 * 1024);
    if (r.location === undefined) return { status: r.status, finalUrl: url.href, headers: r.headers, body: r.body };
    if (hop >= maxRedirects) throw new Error(`more than ${maxRedirects} redirects from ${target}`);
    url = new URL(r.location, url);
  }
}
