import { WebSocketServer, type WebSocket } from "ws";
import { nanoid } from "nanoid";
import { RequestSchema, ResponseSchema, type BridgeHandlers, type Request, type RequestBody } from "./protocol.js";

export interface StartedBridgeServer {
  port: number;
  host: string;
  callExtension<T = unknown>(req: RequestBody, timeoutMs?: number): Promise<T>;
  stop(): Promise<void>;
}

export async function startBridgeServer(opts: { port: number; host?: string; handlers: BridgeHandlers }): Promise<StartedBridgeServer> {
  const requestedHost = opts.host ?? "127.0.0.1";
  const wss = new WebSocketServer({ port: opts.port, host: requestedHost });
  let current: WebSocket | null = null;
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  function dispatchToHandlers(req: Request, ws: WebSocket): void {
    void (async () => {
      try {
        let result: unknown;
        if (req.type === "ping") result = (await opts.handlers.ping?.()) ?? { pong: true };
        else if (req.type === "cookies.pull") {
          if (!opts.handlers.cookiesPull) throw new Error("no cookiesPull handler");
          result = await opts.handlers.cookiesPull(req.domain);
        }
        ws.send(JSON.stringify({ id: req.id, ok: true, result }));
      } catch (err) {
        ws.send(JSON.stringify({ id: req.id, ok: false, error: (err as Error).message }));
      }
    })();
  }

  wss.on("connection", (ws) => {
    if (current && current.readyState === current.OPEN) current.close();
    current = ws;
    ws.on("message", (raw) => {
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
        if (!p) return;
        pending.delete(resParse.data.id);
        if (resParse.data.ok) p.resolve(resParse.data.result);
        else p.reject(new Error(resParse.data.error));
      }
    });
    ws.on("close", () => { if (current === ws) current = null; });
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
          resolve: (v) => { clearTimeout(timer); resolve(v as T); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        target.send(JSON.stringify(full));
      });
    },
    stop: () => new Promise<void>((resolve) => {
      for (const c of wss.clients) c.terminate();
      wss.close(() => resolve());
    }),
  };
}
