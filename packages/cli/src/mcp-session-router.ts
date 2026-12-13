/**
 * Cross-replica routing for MCP browser sessions.
 *
 * Runs inside the auth gate (the tenant is known). A `tools/call` naming a
 * `sessionId` this replica does not hold is looked up in the shared
 * {@link SessionOwnerStore}; when another replica owns it, the request is
 * forwarded there verbatim (same Authorization, Host and body) and the owner's
 * response is streamed back. The owner re-authenticates the request itself.
 *
 * Sessions held locally never touch the store, so the owner pays nothing; only
 * a request that lands on the wrong replica pays one lookup plus one internal hop.
 */
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { timingSafeEqual } from "node:crypto";
import type { GatedHandler } from "./auth-gate.js";
import type { SessionOwnerStore } from "./mcp-session-store.js";

export const FORWARDED_BY_HEADER = "x-hypercrawl-forwarded-by";
export const REPLICA_AUTH_HEADER = "x-hypercrawl-replica-auth";

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
  "transfer-encoding", "upgrade", "content-length",
]);

/** Session ids named by `tools/call` messages in a JSON-RPC body (single or batch). */
export function sessionIdsOf(body: unknown): string[] {
  const ids: string[] = [];
  for (const m of Array.isArray(body) ? body : [body]) {
    if (!m || typeof m !== "object" || (m as { method?: unknown }).method !== "tools/call") continue;
    const args = (m as { params?: { arguments?: unknown } }).params?.arguments;
    const id = args && typeof args === "object" ? (args as { sessionId?: unknown }).sessionId : undefined;
    if (typeof id === "string" && id.length > 0 && id.length <= 200) ids.push(id);
  }
  return ids;
}

/** True when the request was forwarded by another replica (loop guard). */
export function isForwarded(req: IncomingMessage): boolean {
  return req.headers[FORWARDED_BY_HEADER] !== undefined;
}

/** True when a forwarded request carries the shared replica secret (skip double quota counting). */
export function isTrustedForward(req: IncomingMessage, secret: string | undefined): boolean {
  if (!secret || !isForwarded(req)) return false;
  const presented = req.headers[REPLICA_AUTH_HEADER];
  if (typeof presented !== "string") return false;
  const a = Buffer.from(presented), b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface SessionRouterOptions {
  owners: SessionOwnerStore;
  /** This replica's base URL, as recorded in the owner store. */
  self: string;
  /** Whether this process holds the session (skips the store lookup). */
  isLocal: (tenantId: string, sessionId: string) => boolean;
  tenantOf: () => string;
  /** HYPERCRAWL_REPLICA_SECRET, attached to forwarded requests. */
  secret?: string;
  /** Upstream timeout. Default 10 minutes (browser steps can be slow). */
  timeoutMs?: number;
  /** Observes each forward (bench/metrics). */
  onForward?: (owner: string, ms: number) => void;
}

export function createSessionRouter(opts: SessionRouterOptions, local: GatedHandler): GatedHandler {
  return async (req, res, parsedBody, uid) => {
    if (!isForwarded(req)) {
      const tenantId = opts.tenantOf();
      for (const id of sessionIdsOf(parsedBody)) {
        if (opts.isLocal(tenantId, id)) continue;
        let owner: string | null = null;
        try { owner = await opts.owners.lookup(tenantId, id); } catch (error) {
          console.error(`hypercrawl: session owner lookup failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (owner && owner !== opts.self) {
          await forward(req, res, parsedBody, owner, opts);
          return;
        }
      }
    }
    await local(req, res, parsedBody, uid);
  };
}

function forward(
  req: IncomingMessage,
  res: ServerResponse,
  parsedBody: unknown,
  owner: string,
  opts: SessionRouterOptions,
): Promise<void> {
  const started = performance.now();
  const target = new URL(req.url ?? "/mcp", owner);
  const body = Buffer.from(JSON.stringify(parsedBody ?? null));
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name)) continue;
    headers[name] = value;
  }
  headers["content-length"] = String(body.length);
  headers[FORWARDED_BY_HEADER] = opts.self;
  if (opts.secret) headers[REPLICA_AUTH_HEADER] = opts.secret;
  else delete headers[REPLICA_AUTH_HEADER];
  const send = target.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<void>((resolve) => {
    const upstream = send(target, { method: req.method ?? "POST", headers, timeout: opts.timeoutMs ?? 600_000 }, (reply) => {
      const out: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(reply.headers)) {
        if (value !== undefined && !HOP_BY_HOP.has(name)) out[name] = value;
      }
      res.writeHead(reply.statusCode ?? 502, out);
      reply.pipe(res);
      reply.once("end", () => { opts.onForward?.(owner, performance.now() - started); resolve(); });
      reply.once("error", () => { res.destroy(); resolve(); });
    });
    const fail = (message: string): void => {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.setHeader("content-type", "application/json");
        const id = (Array.isArray(parsedBody) ? parsedBody[0] : parsedBody) as { id?: unknown } | undefined;
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message }, id: id?.id ?? null }));
      } else {
        res.destroy();
      }
      resolve();
    };
    upstream.once("timeout", () => upstream.destroy(new Error("timeout")));
    upstream.once("error", () => fail(
      "The browser session lives on another server replica that is not reachable. Open a new session with hypercrawl_browser_open."));
    res.once("close", () => { if (!res.writableEnded) upstream.destroy(); });
    upstream.end(body);
  });
}
