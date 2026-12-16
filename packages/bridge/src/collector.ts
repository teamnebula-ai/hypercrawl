import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { WebSocket } from "ws";
import { wsModule } from "./lazy-deps.js";
import { nanoid } from "nanoid";
import { z } from "zod";
import { normalizeLinkedInReadUrl, PageReadResultSchema, ResponseSchema, type Cookie, type LinkedInReadPage, type PageReadResult } from "./protocol.js";
import type { LinkedInLocalEngine } from "./linkedin-local.js";
import { LinkedInLoginSchema } from "./linkedin-local-login.js";
import { LINKEDIN_LOCAL_ERRORS, LinkedInLocalConfigSchema, LinkedInSearchInputSchema } from "./linkedin-local-protocol.js";
import type { PageReader } from "./mcp-gateway.js";
import type { IncomingMessage as Request, ServerResponse as Response } from "node:http";

export const CollectorConfigSchema = z.object({
  extensionId: z.string().regex(/^[a-p]{32}$/),
  token: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
  tenant: z.literal("local"),
  port: z.number().int().min(1024).max(65535).default(9867),
  /** Optional: read LinkedIn through linkedin-mcp-server on this Mac when Chrome cannot (linkedin-local.ts). */
  linkedinMcp: LinkedInLocalConfigSchema.optional(),
}).strict();
export type CollectorConfig = z.infer<typeof CollectorConfigSchema>;

/** The bearer credential must never be readable by another local user. */
export async function readCollectorConfig(path: string): Promise<CollectorConfig> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.() || stat.size > 4096) {
      throw new Error("Collector config must be an owned regular file with mode 0600 (at most 4096 bytes)");
    }
    // Never include Zod's input or the file content in diagnostics.
    const result = CollectorConfigSchema.safeParse(JSON.parse(await file.readFile("utf8")));
    if (!result.success) throw new Error("Invalid Collector config");
    return result.data;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("Invalid Collector config JSON");
    throw error;
  } finally { await file.close(); }
}

const MAX_WIRE_BYTES = 2 * 1024 * 1024;
const REQUEST_BYTES = 8192;
const ERRORS = new Set(["collector_unavailable", "collector_busy", "collector_auth_required", "collector_not_enabled", "collector_permission_required", "collector_url_not_allowed", "collector_navigation_changed", "collector_page_too_large", "collector_timeout", ...LINKEDIN_LOCAL_ERRORS]);
/** Chrome could not take the read at all, as opposed to reading the wrong or an oversized page. */
const CHROME_CANNOT_READ = new Set(["collector_unavailable", "collector_busy", "collector_auth_required", "collector_not_enabled", "collector_permission_required"]);
/** Longest a caller waits for the local engine: a cold start plus one read. */
const LINKEDIN_LOCAL_TIMEOUT_MS = 75_000;

function reply(res: ServerResponse, status: number, value: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(value));
}

async function readBody(req: IncomingMessage, limit = REQUEST_BYTES): Promise<unknown> {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error("request_too_large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export interface CollectorBroker {
  port: number;
  connected(): boolean;
  stop(): Promise<void>;
}

/** One local broker survives MCP reconnects; each SSH client authenticates independently. */
export async function startCollectorBroker(config: CollectorConfig, opts: { port?: number; timeoutMs?: number; heartbeatMs?: number;
  /** The Mac's LinkedIn engine, given a way to ask the extension for the LinkedIn login saved there. */
  linkedin?: (login: () => Promise<Cookie[]>) => LinkedInLocalEngine;
  mcp?: (read: PageReader) => { handle(req: Request, res: Response, body: unknown): Promise<void>; stop(): Promise<void> } } = {}): Promise<CollectorBroker> {
  CollectorConfigSchema.parse(config);
  const timeoutMs = opts.timeoutMs ?? 25_000;
  const token = Buffer.from(`Bearer ${config.token}`);
  const server = createServer();
  const sockets = new Set<import("node:net").Socket>();
  const wss = new (wsModule().WebSocketServer)({ noServer: true, maxPayload: MAX_WIRE_BYTES });
  let current: WebSocket | undefined;
  let heartbeatId: string | undefined;
  let closing = false;
  let stopped: Promise<void> | undefined;
  let outstanding = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  function rejectPending(): void {
    for (const call of pending.values()) call.reject(new Error("collector_unavailable"));
    pending.clear();
  }
  function askExtension(request: { type: "page.read"; url: string } | { type: "linkedin.login" }): Promise<unknown> {
    if (closing || !current || current.readyState !== current.OPEN) return Promise.reject(new Error("collector_unavailable"));
    const ws = current;
    const id = nanoid();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error("collector_timeout")); }, timeoutMs);
      pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      ws.send(JSON.stringify({ id, ...request }), error => {
        if (error) { const call = pending.get(id); pending.delete(id); call?.reject(new Error("collector_unavailable")); }
      });
    });
  }
  function callExtension(url: string): Promise<PageReadResult> {
    return askExtension({ type: "page.read", url }).then(value => {
      const result = PageReadResultSchema.safeParse(value);
      if (!result.success) throw new Error("collector_read_failed");
      if (normalizeLinkedInReadUrl(result.data.url) !== url) throw new Error("collector_navigation_changed");
      if (Buffer.byteLength(JSON.stringify(result.data)) > MAX_WIRE_BYTES) throw new Error("collector_page_too_large");
      return { ...result.data, url };
    });
  }
  function readPage(url: string, cancelled: () => boolean): Promise<PageReadResult> {
    if (closing || !current) return Promise.reject(new Error("collector_unavailable"));
    if (outstanding >= 8) return Promise.reject(new Error("collector_busy"));
    outstanding += 1;
    // A disconnected/timed-out HTTP caller must never cause a later navigation.
    const result = queue.then(() => {
      if (cancelled()) throw new Error("collector_unavailable");
      return callExtension(url);
    });
    queue = result.catch(() => undefined);
    return result.finally(() => { outstanding -= 1; });
  }
  const linkedin = opts.linkedin?.(async () => LinkedInLoginSchema.parse(await askExtension({ type: "linkedin.login" })));
  /** Chrome first; then the Mac's own LinkedIn browser, before any caller falls back to a proxied route. */
  async function readAnywhere(url: string, cancelled: () => boolean, onLocal?: () => void): Promise<LinkedInReadPage> {
    try { return await readPage(url, cancelled); }
    catch (error) {
      if (closing || cancelled() || !linkedin?.supports(url) || !CHROME_CANNOT_READ.has((error as Error).message)) throw error;
      onLocal?.();
      return linkedin.readPage(url, cancelled);
    }
  }
  const mcp = opts.mcp?.(readAnywhere);

  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  server.on("request", (req, res) => {
    void (async () => {
      // Reject browser fetches even with a guessed token. No CORS or cookies.
      const authorization = Buffer.from(req.headers.authorization ?? "");
      if (req.socket.remoteAddress !== "127.0.0.1" || req.headers.origin !== undefined
        || !/^127\.0\.0\.1:\d+$/.test(req.headers.host ?? "")
        || authorization.length !== token.length || !timingSafeEqual(authorization, token)) {
        reply(res, 401, { error: "unauthorized" }); return;
      }
      if (req.method === "GET" && req.url === "/health") {
        reply(res, 200, { connected: Boolean(current && current.readyState === current.OPEN), tenant: config.tenant }); return;
      }
      if (req.url === "/mcp" && mcp) {
        if (!["POST", "GET", "DELETE"].includes(req.method ?? "") || (req.method === "POST" && req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json")) {
          reply(res, 400, { error: "invalid_request" }); return;
        }
        let body: unknown;
        try { body = req.method === "POST" ? await readBody(req, 1024 * 1024) : undefined; }
        catch { reply(res, 400, { error: "invalid_request" }); return; }
        await mcp.handle(req, res, body); return;
      }
      const searching = req.url === "/linkedin-search" && linkedin !== undefined;
      if (req.method !== "POST" || (req.url !== "/page" && !searching)) { reply(res, 404, { error: "not_found" }); return; }
      if (req.headers["content-type"] !== "application/json" || Number(req.headers["content-length"] ?? 0) > REQUEST_BYTES) {
        reply(res, 400, { error: "invalid_request" }); return;
      }
      const gone = () => res.destroyed || res.writableEnded || req.aborted;
      const replyError = (error: unknown) => {
        const message = error instanceof Error && ERRORS.has(error.message) ? error.message : "collector_read_failed";
        reply(res, message === "linkedin_not_found" ? 404 : 503, { error: message });
      };
      const limit = (ms: number) => setTimeout(() => reply(res, 503, { error: "collector_timeout" }), ms);
      if (searching) {
        let input: z.infer<typeof LinkedInSearchInputSchema>;
        try { input = LinkedInSearchInputSchema.parse(await readBody(req)); }
        catch { reply(res, 400, { error: "invalid_request" }); return; }
        const timer = limit(LINKEDIN_LOCAL_TIMEOUT_MS);
        try { reply(res, 200, await linkedin!.search(input.kind, input.keywords, gone)); }
        catch (error) { replyError(error); } finally { clearTimeout(timer); }
        return;
      }
      let url: string;
      try {
        const input = z.object({ url: z.string().max(4096) }).strict().parse(await readBody(req));
        url = normalizeLinkedInReadUrl(input.url);
      } catch { reply(res, 400, { error: "collector_url_not_allowed" }); return; }
      let deadline = limit(timeoutMs);
      try { reply(res, 200, await readAnywhere(url, gone, () => { clearTimeout(deadline); deadline = limit(LINKEDIN_LOCAL_TIMEOUT_MS); })); }
      catch (error) { replyError(error); } finally { clearTimeout(deadline); }
    })().catch(() => reply(res, 500, { error: "collector_read_failed" }));
  });
  server.on("upgrade", (req, socket, head) => {
    if (closing || req.socket.remoteAddress !== "127.0.0.1" || req.headers.origin !== `chrome-extension://${config.extensionId}`
      || req.url !== "/" || !/^127\.0\.0\.1:\d+$/.test(req.headers.host ?? "") || current) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
  });
  wss.on("connection", (ws: WebSocket) => {
    current = ws;
    heartbeatId = undefined;
    ws.on("message", raw => {
      if (ws !== current) return;
      let value: unknown;
      try { value = JSON.parse(String(raw)); } catch { return; }
      const response = ResponseSchema.safeParse(value);
      if (!response.success) return;
      if (response.data.id === heartbeatId) { heartbeatId = undefined; return; }
      const call = pending.get(response.data.id);
      if (!call) return;
      pending.delete(response.data.id);
      if (response.data.ok) call.resolve(response.data.result);
      else call.reject(new Error(ERRORS.has(response.data.error) ? response.data.error : "collector_read_failed"));
    });
    ws.on("close", () => { if (current === ws) { current = undefined; rejectPending(); } });
    ws.on("error", () => { if (current === ws) { current = undefined; rejectPending(); } ws.terminate(); });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(opts.port ?? config.port, "127.0.0.1", resolve); });
  // Keep errors out of the MCP stream and avoid printing request bodies or tokens.
  server.on("error", () => undefined);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Collector failed to bind");
  // Chrome MV3 keeps a worker alive when WebSocket messages arrive within its
  // 30-second idle window. A JSON ping also proves the worker is responsive.
  const heartbeat = setInterval(() => {
    const ws = current;
    if (!ws || ws.readyState !== ws.OPEN) return;
    if (heartbeatId) { ws.terminate(); return; }
    heartbeatId = nanoid();
    try {
      ws.send(JSON.stringify({ id: heartbeatId, type: "ping" }), error => { if (error) ws.terminate(); });
    } catch { ws.terminate(); }
  }, opts.heartbeatMs ?? 20_000);
  heartbeat.unref();
  return {
    port: address.port,
    connected: () => Boolean(current && current.readyState === current.OPEN),
    stop: () => {
      if (stopped) return stopped;
      closing = true;
      clearInterval(heartbeat);
      current = undefined;
      rejectPending();
      const httpStopped = new Promise<void>(resolve => server.close(() => resolve()));
      stopped = (async () => { try { await Promise.all([mcp?.stop(), linkedin?.stop()]); } finally { await httpStopped; } })();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      for (const socket of sockets) socket.destroy();
      return stopped;
    },
  };
}
