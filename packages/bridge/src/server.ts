import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";
import { wsModule } from "./lazy-deps.js";
import { nanoid } from "nanoid";
import { isBridgeTimeout, RequestSchema, ResponseSchema, type BridgeHandlers, type Request, type RequestBody } from "./protocol.js";

export interface StartedBridgeServer {
  port: number;
  host: string;
  callExtension<T = unknown>(req: RequestBody, timeoutMs?: number): Promise<T>;
  stop(): Promise<void>;
}

export interface BridgeAccessOptions {
  /** Pairing token; when set every client must present it. Default HYPERCRAWL_BRIDGE_TOKEN. */
  token?: string;
  /** Allowed extension ids. Empty = any chrome-extension:// origin. Default HYPERCRAWL_EXTENSION_IDS. */
  extensionIds?: readonly string[];
  /** Accept clients without an Origin header (CLI tools). Default HYPERCRAWL_BRIDGE_ALLOW_NO_ORIGIN=1. */
  allowNoOrigin?: boolean;
}

export function bridgeAccessFromEnv(env: NodeJS.ProcessEnv = process.env): Required<BridgeAccessOptions> {
  return {
    token: (env.HYPERCRAWL_BRIDGE_TOKEN ?? "").trim(),
    extensionIds: (env.HYPERCRAWL_EXTENSION_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean),
    allowNoOrigin: (env.HYPERCRAWL_BRIDGE_ALLOW_NO_ORIGIN ?? "").trim() === "1",
  };
}

function tokenMatches(presented: string | null, expected: string): boolean {
  if (!expected || !presented) return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The token a client presented: `Authorization: Bearer <t>` (Node clients) or `?token=<t>` (browsers cannot set headers). */
function presentedToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  const bearer = typeof auth === "string" ? /^Bearer (.+)$/.exec(auth)?.[1] : undefined;
  if (bearer) return bearer;
  try { return new URL(req.url ?? "/", "ws://bridge").searchParams.get("token"); } catch { return null; }
}

/**
 * Decide whether a WebSocket upgrade may connect. Any web page can open a WebSocket to
 * 127.0.0.1, so http(s) and other non-extension Origins are always refused; an
 * extension Origin must be on the allowlist when one is configured. A client with no
 * Origin (not a browser) is admitted only with a valid pairing token or when
 * explicitly allowed. With a token configured every client must present it.
 */
export function bridgeUpgradeAllowed(req: IncomingMessage, access: Required<BridgeAccessOptions>): boolean {
  const origin = req.headers.origin;
  const tokenOk = tokenMatches(presentedToken(req), access.token);
  if (access.token && !tokenOk) return false;
  if (origin === undefined || origin === "") return tokenOk || access.allowNoOrigin;
  const m = /^chrome-extension:\/\/([a-p]{32}|[A-Za-z0-9_-]{1,64})$/.exec(origin);
  if (!m) return false;
  return access.extensionIds.length === 0 || access.extensionIds.includes(m[1]!);
}

export async function startBridgeServer(opts: { port: number; host?: string; handlers: BridgeHandlers; access?: BridgeAccessOptions }): Promise<StartedBridgeServer> {
  const requestedHost = opts.host ?? "127.0.0.1";
  const access = { ...bridgeAccessFromEnv(), ...Object.fromEntries(Object.entries(opts.access ?? {}).filter(([, v]) => v !== undefined)) } as Required<BridgeAccessOptions>;
  const wss = new (wsModule().WebSocketServer)({
    port: opts.port,
    host: requestedHost,
    verifyClient: (info: { req: IncomingMessage }) => bridgeUpgradeAllowed(info.req, access),
  });
  let current: WebSocket | null = null;
  let closing = false;
  let stopped: Promise<void> | undefined;
  const active = new Set<Promise<void>>();
  const pending = new Map<string, { ws: WebSocket; resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  function rejectSocket(ws: WebSocket, error: Error): void {
    for (const [id, call] of pending) {
      if (call.ws !== ws) continue;
      pending.delete(id); call.reject(error);
    }
  }

  function reply(ws: WebSocket, frame: unknown): void {
    if (closing || current !== ws || ws.readyState !== ws.OPEN) return;
    const encoded = JSON.stringify(frame);
    try {
      ws.send(encoded, (error) => { if (error) { rejectSocket(ws, error); ws.terminate(); } });
    } catch (error) { rejectSocket(ws, error as Error); ws.terminate(); }
  }

  function dispatchToHandlers(req: Request, ws: WebSocket): void {
    const task = (async () => {
      try {
        let result: unknown;
        if (req.type === "ping") result = (await opts.handlers.ping?.()) ?? { pong: true };
        else if (req.type === "cookies.pull") {
          if (!opts.handlers.cookiesPull) throw new Error("no cookiesPull handler");
          result = await opts.handlers.cookiesPull(req.domain);
        } else if (req.type === "page.read") {
          if (!opts.handlers.pageRead) throw new Error("no pageRead handler");
          result = await opts.handlers.pageRead(req.url);
        }
        reply(ws, { id: req.id, ok: true, result });
      } catch (err) {
        reply(ws, { id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    active.add(task);
    void task.then(() => active.delete(task), () => active.delete(task));
  }

  wss.on("connection", (ws) => {
    if (closing) { ws.terminate(); return; }
    if (current) {
      rejectSocket(current, new Error("bridge_unavailable: extension replaced"));
      current.close();
    }
    current = ws;
    ws.on("message", (raw) => {
      if (closing || current !== ws) return;
      const text = String(raw);
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return; }
      // Request frame? -> dispatch to local handlers
      const reqParse = RequestSchema.safeParse(parsed);
      if (reqParse.success) {
        dispatchToHandlers(reqParse.data, ws);
        return;
      }
      // Response frame? -> resolve a pending callExtension
      const resParse = ResponseSchema.safeParse(parsed);
      if (resParse.success) {
        const p = pending.get(resParse.data.id);
        if (!p || p.ws !== ws) return;
        pending.delete(resParse.data.id);
        if (resParse.data.ok) p.resolve(resParse.data.result);
        else p.reject(new Error(resParse.data.error));
      }
    });
    ws.on("close", () => {
      rejectSocket(ws, new Error("bridge_unavailable: extension disconnected"));
      if (current === ws) current = null;
    });
    ws.on("error", (error) => rejectSocket(ws, error));
  });

  // Wait for the bind, but degrade gracefully if the port is already taken.
  // The bridge is an optional browser-extension channel; a port collision
  // (stale process, second session, or an MCP reconnect racing the old
  // child's teardown) must NOT take down the MCP stdio server that shares
  // this process. Before this guard, an unhandled EADDRINUSE 'error' event
  // crashed serve outright and surfaced to the client as a -32000 failure.
  const bound = await new Promise<boolean>((resolve, reject) => {
    wss.once("listening", () => resolve(true));
    wss.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        // stderr only — stdout carries the MCP JSON-RPC stream.
        console.error(`[hypercrawl] bridge port ${opts.port} already in use; running without browser bridge`);
        resolve(false);
      } else {
        reject(err);
      }
    });
  });

  if (!bound) {
    wss.close();
    return {
      port: opts.port,
      host: requestedHost,
      callExtension<T>(): Promise<T> {
        return Promise.reject(new Error("bridge_unavailable: port in use by another instance"));
      },
      stop: () => Promise.resolve(),
    };
  }

  // Keep a persistent error handler so a post-bind socket error can't crash
  // the stdio MCP process either — same failure class as the bind race above.
  wss.on("error", (err) => console.error(`[hypercrawl] bridge server error: ${(err as Error).message}`));

  const addr = wss.address();
  const port = typeof addr === "object" && addr ? addr.port : opts.port;
  const host = typeof addr === "object" && addr ? addr.address : requestedHost;

  return {
    port,
    host,
    callExtension<T>(req: RequestBody, timeoutMs = 10_000): Promise<T> {
      if (!isBridgeTimeout(timeoutMs)) return Promise.reject(new RangeError("bridge timeout must be a positive safe integer <= 2147483647"));
      if (closing) return Promise.reject(new Error("bridge_unavailable: server stopped"));
      if (!current || current.readyState !== current.OPEN) {
        return Promise.reject(new Error("bridge_unavailable: no extension connected"));
      }
      const id = nanoid();
      const full = { id, ...req } as Request;
      const target = current;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`bridge request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, {
          ws: target,
          resolve: (v) => { clearTimeout(timer); resolve(v as T); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        const failed = (error?: Error) => {
          if (!error) return;
          const call = pending.get(id);
          if (call) { pending.delete(id); call.reject(error); rejectSocket(target, error); target.terminate(); }
        };
        try { target.send(JSON.stringify(full), failed); } catch (error) { failed(error as Error); }
      });
    },
    stop: () => {
      if (stopped) return stopped;
      closing = true;
      current = null;
      for (const [id, call] of pending) { pending.delete(id); call.reject(new Error("bridge_unavailable: server stopped")); }
      const closed = new Promise<void>((resolve) => wss.close(() => resolve()));
      for (const c of wss.clients) c.terminate();
      stopped = (async () => { await closed; await Promise.allSettled([...active]); })();
      return stopped;
    },
  };
}
