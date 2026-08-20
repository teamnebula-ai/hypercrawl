/**
 * REST façade — a small tenant-aware HTTP surface so non-MCP callers (NEBOS,
 * Trigger.dev, scripts) can drive HyperCrawl without speaking MCP JSON-RPC.
 *
 * Auth is API-key -> tenant: the Bearer key is resolved to a tenant, and the
 * operation runs INSIDE that tenant's context (runWithTenant), so the same
 * store-backed handlers scope to the caller's tenant. Fails CLOSED — an absent
 * or unresolvable key on an authed route is 401, never a fallback tenant. Only
 * /v1/health and /v1/openapi.json are open.
 *
 * The core is a pure request->response function (handleRest) so routing, auth,
 * and validation are unit-tested without a socket; createRestFacade is the thin
 * node:http adapter that reads the body and writes the response.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { runWithTenant } from "./tenant-context.js";

export interface RestFacadeDeps {
  /** Resolve a raw API key to its tenant, or null (fail closed). */
  resolveTenant: (apiKey: string) => Promise<{ tenantId: string } | null>;
  crawl: (url: string, opts: { format?: "markdown" | "html" }) => Promise<unknown>;
  search: (query: string, opts: { provider?: string }) => Promise<unknown>;
  acquire: (url: string, opts: { intent?: "markdown" | "data" }) => Promise<unknown>;
  /** The OpenAPI document served at /v1/openapi.json. */
  openApiSpec: unknown;
  /** Local-dev escape hatch: skip auth (loopback only). Never set in production. */
  authDisabled?: boolean;
}

export interface RestRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: unknown;
}

export interface RestResponse {
  status: number;
  json: unknown;
}

const ok = (json: unknown): RestResponse => ({ status: 200, json });
const fail = (status: number, message: string): RestResponse => ({ status, json: { error: message } });

function bearer(headers: Record<string, string | undefined>): string | null {
  const h = headers.authorization ?? headers.Authorization;
  if (!h) return null;
  const m = /^Bearer (.+)$/.exec(h);
  return m?.[1] ?? null;
}

function requireUrl(body: unknown): string | null {
  const url = (body as { url?: unknown })?.url;
  return typeof url === "string" && url.length > 0 ? url : null;
}

/** Pure request handler — routing, auth, validation, dispatch. */
export async function handleRest(req: RestRequest, deps: RestFacadeDeps): Promise<RestResponse> {
  const { method, path } = req;

  // Open routes — no auth, no tenant.
  if (method === "GET" && (path === "/v1/health" || path === "/v1/healthz")) return ok({ ok: true });
  if (method === "GET" && path === "/v1/openapi.json") return ok(deps.openApiSpec);

  // Everything else is an authed operation. Resolve the tenant (fail closed).
  let tenantId: string | undefined;
  if (!deps.authDisabled) {
    const key = bearer(req.headers);
    if (!key) return fail(401, "missing API key");
    const resolved = await deps.resolveTenant(key);
    if (!resolved) return fail(401, "invalid API key");
    tenantId = resolved.tenantId;
  }

  // Run the matched operation under the resolved tenant.
  const run = <T>(fn: () => Promise<T>): Promise<T> =>
    tenantId ? runWithTenant(tenantId, fn) : fn();

  if (method === "POST" && path === "/v1/crawl") {
    const url = requireUrl(req.body);
    if (!url) return fail(400, "body requires a 'url' string");
    const format = (req.body as { format?: "markdown" | "html" }).format;
    return ok(await run(() => deps.crawl(url, format ? { format } : {})));
  }

  if (method === "POST" && path === "/v1/acquire") {
    const url = requireUrl(req.body);
    if (!url) return fail(400, "body requires a 'url' string");
    const intent = (req.body as { intent?: "markdown" | "data" }).intent;
    return ok(await run(() => deps.acquire(url, intent ? { intent } : {})));
  }

  if (method === "POST" && path === "/v1/search") {
    const query = (req.body as { query?: unknown })?.query;
    if (typeof query !== "string" || query.length === 0) return fail(400, "body requires a 'query' string");
    const provider = (req.body as { provider?: string }).provider;
    return ok(await run(() => deps.search(query, provider ? { provider } : {})));
  }

  return fail(404, `no route for ${method} ${path}`);
}

/** node:http adapter: read the JSON body, dispatch to handleRest, write the response. */
export function createRestFacade(
  deps: RestFacadeDeps
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        let body: unknown;
        const raw = Buffer.concat(chunks).toString("utf8");
        if (raw) {
          try {
            body = JSON.parse(raw);
          } catch {
            writeJson(res, fail(400, "invalid JSON body"));
            return;
          }
        }
        const path = (req.url ?? "").split("?")[0] ?? "";
        try {
          const result = await handleRest(
            { method: req.method ?? "GET", path, headers: req.headers as Record<string, string | undefined>, body },
            deps
          );
          writeJson(res, result);
        } catch (e) {
          writeJson(res, fail(500, (e as Error).message));
        }
      })();
    });
  };
}

function writeJson(res: ServerResponse, r: RestResponse): void {
  if (res.headersSent) return;
  res.statusCode = r.status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(r.json));
}
