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
  /**
   * Resolve a raw API key to its tenant (+ optional scoped permissions), or null
   * (fail closed). OPTIONAL: when a DB is not configured the resolver is omitted,
   * and an authed route then returns 503 (auth unavailable) rather than a 500.
   */
  resolveTenant?: (apiKey: string) => Promise<{ tenantId: string; permissions?: string[] } | null>;
  /** Per-platform account-pool state. Absent -> the route answers 503. */
  accounts?: () => Promise<unknown>;
  /** Enroll an account from a caller-supplied session. Encrypted at rest. */
  enrollAccount?: (input: {
    platform: string;
    label: string;
    storageState: { cookies: unknown[]; origins: unknown[] };
    proxyUrl?: string;
  }) => Promise<void>;
  /** Remove an account from the pool. Returns rows deleted (0 = not found). */
  deleteAccount?: (platform: string, label: string) => Promise<number>;
  crawl: (url: string, opts: { format?: "markdown" | "html" }) => Promise<unknown>;
  search: (
    query: string,
    opts: { provider?: string; signal?: AbortSignal },
  ) => Promise<unknown>;
  acquire: (
    url: string,
    opts: { intent?: "markdown" | "data"; needle?: string },
  ) => Promise<unknown>;
  /** DNS-pinned acquisition used by /v1/analyze for caller-controlled URLs. */
  acquirePublicSource?: (
    url: string,
    opts: { needle: string; signal?: AbortSignal },
  ) => Promise<{ url: string; result: unknown }>;
  /** Process-wide permit shared by source validation and acquisition work. */
  withAnalyzePermit?: <T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  /**
   * Instagram profile + audience discovery for one reference account.
   *
   * Exists as its own route rather than as an `acquire` intent because the
   * caller (EngageMate onboarding) needs a SHAPE, not a page: a profile record
   * whose field names it can score, and a candidate list it can rank. Routing
   * that through the generic ladder would hand it a markdown blob.
   */
  instagramDiscover: (
    referenceUrl: string,
    opts: { searchTerms: string[]; limit: number },
  ) => Promise<{ profile: Record<string, unknown>; candidates: Record<string, unknown>[] }>;
  /** The OpenAPI document served at /v1/openapi.json. */
  openApiSpec: unknown;
  /**
   * Local-dev escape hatch: skip auth. Honored ONLY for loopback peers — a
   * request from a non-loopback address still requires a key even when this is
   * set, so flipping it on a public bind cannot open the surface. Never for prod.
   */
  authDisabled?: boolean;
}

export interface RestRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: unknown;
  /** Aborts queued and in-flight work when the HTTP client disconnects. */
  signal?: AbortSignal;
  /** Peer address (req.socket.remoteAddress); gates the authDisabled bypass. */
  remoteAddress?: string;
}

export interface RestResponse {
  status: number;
  json: unknown;
}

class AnalyzeCapacityError extends Error {}

const ok = (json: unknown): RestResponse => ({ status: 200, json });
const fail = (status: number, message: string): RestResponse => ({ status, json: { error: message } });

/** Per-route permission scope. An empty/undefined key permission list = full access. */
const ROUTE_SCOPE: Record<string, string> = {
  "/v1/crawl": "crawl",
  "/v1/acquire": "acquire",
  "/v1/search": "search",
  // Discovery drives a real browser through a residential proxy, so it is
  // scoped separately from the cheap fetch routes: a key allowed to crawl is
  // not automatically allowed to spend proxy budget.
  "/v1/instagram/discover": "instagram",
  // Read-only pool state. Scoped separately because it answers "can this tenant
  // authenticate as anyone" -- useful to a caller, and not something a
  // crawl-only key should enumerate.
  "/v1/accounts": "accounts",
  "/v1/analyze": "analyze",
};

/** True only for loopback peers. Undefined/unknown is NOT loopback (fail closed). */
export function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

/** A key with no explicit permissions has full access; a scoped key is limited. */
function permitted(permissions: string[] | undefined, scope: string): boolean {
  return !permissions || permissions.length === 0 || permissions.includes(scope);
}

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

function httpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.username === "" && parsed.password === ""
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}

function searchResultUrls(value: unknown): string[] {
  const rows = (value as { results?: unknown })?.results;
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) => httpUrl((row as { url?: unknown })?.url))
    .filter((url): url is string => url !== null);
}

function renderAnalyzeOutput(
  format: "json" | "markdown" | "table",
  items: Array<{ url: string; result: unknown }>,
): unknown {
  if (format === "json") return items;
  if (format === "table") {
    const escape = (value: string): string => value.replaceAll("|", "\\|").replaceAll("\n", " ");
    return [
      "| Source | Result |",
      "| --- | --- |",
      ...items.map(
        ({ url, result }) => `| ${escape(url)} | ${escape(JSON.stringify(result) ?? "null")} |`,
      ),
    ].join("\n");
  }
  return items
    .map(({ url, result }) => {
      const markdown = (result as { markdown?: unknown })?.markdown;
      return `## ${url}\n\n${typeof markdown === "string" ? markdown : `\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\``}`;
    })
    .join("\n\n");
}

async function mapWithConcurrency<T, U>(
  values: readonly T[],
  limit: number,
  mapper: (value: T) => Promise<U>,
  signal?: AbortSignal,
): Promise<U[]> {
  const output = new Array<U>(values.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < values.length) {
      if (signal?.aborted) throw signal.reason ?? new Error("request aborted");
      const index = next++;
      output[index] = await mapper(values[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
  return output;
}

class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Array<{ grant: () => void; reject: (error: unknown) => void }> = [];

  constructor(
    private readonly limit: number,
    private readonly maxWaiters: number,
    private readonly queueTimeoutMs: number,
  ) {}

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw signal.reason ?? new Error("request aborted");
    await new Promise<void>((resolve, reject) => {
      if (this.active < this.limit) {
        this.active += 1;
        resolve();
      } else {
        if (this.waiters.length >= this.maxWaiters) {
          throw new AnalyzeCapacityError("analyze capacity exhausted");
        }
        let timer: ReturnType<typeof setTimeout>;
        const onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          clearTimeout(timer);
          reject(signal?.reason ?? new Error("request aborted"));
        };
        const waiter = {
          grant: () => {
            signal?.removeEventListener("abort", onAbort);
            clearTimeout(timer);
            resolve();
          },
          reject,
        };
        timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new AnalyzeCapacityError("analyze queue deadline exceeded"));
        }, this.queueTimeoutMs);
        timer.unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });
        this.waiters.push(waiter);
      }
    });
    try {
      return await task();
    } finally {
      const next = this.waiters.shift();
      if (next) next.grant();
      else this.active -= 1;
    }
  }
}

export const ANALYZE_CONCURRENCY = 3;
export const ANALYZE_DEFAULT_MAX_RESULTS = 5;
export const ANALYZE_MAX_RESULTS = 10;
export const ANALYZE_MAX_RESULT_BYTES = 5_000_000;
export const ANALYZE_MAX_PROMPT_CHARS = 4_096;
export const ANALYZE_MAX_WAITERS = 100;
export const ANALYZE_QUEUE_TIMEOUT_MS = 10_000;

const analyzeWork = new AsyncSemaphore(
  ANALYZE_CONCURRENCY,
  ANALYZE_MAX_WAITERS,
  ANALYZE_QUEUE_TIMEOUT_MS,
);

type AnalyzeItem =
  | { url: string; ok: true; result: unknown }
  | { url: string; ok: false; error: string };

/** Pure request handler — routing, auth, validation, dispatch. */
export async function handleRest(req: RestRequest, deps: RestFacadeDeps): Promise<RestResponse> {
  const { method, path } = req;

  // Open routes — no auth, no tenant.
  if (method === "GET" && (path === "/v1/health" || path === "/v1/healthz")) return ok({ ok: true });

  if (method === "GET" && path === "/v1/openapi.json") return ok(deps.openApiSpec);

  // Everything else is an authed operation. The authDisabled bypass is honored
  // ONLY for loopback peers, so setting it on a public bind cannot open auth.
  let tenantId: string | undefined;
  let permissions: string[] | undefined;
  const loopbackBypass = deps.authDisabled === true && isLoopback(req.remoteAddress);
  if (!loopbackBypass) {
    if (typeof deps.resolveTenant !== "function") return fail(503, "auth unavailable");
    const key = bearer(req.headers);
    if (!key) return fail(401, "missing API key");
    const resolved = await deps.resolveTenant(key);
    if (!resolved) return fail(401, "invalid API key");
    tenantId = resolved.tenantId;
    permissions = resolved.permissions;
  }

  // Per-route permission scope (the loopback bypass is unrestricted / full).
  const scope = ROUTE_SCOPE[path];
  if (!loopbackBypass && scope && !permitted(permissions, scope)) {
    return fail(403, `api key not permitted for ${scope}`);
  }

  // Run the matched operation under the resolved tenant.
  const run = <T>(fn: () => Promise<T>): Promise<T> =>
    tenantId ? runWithTenant(tenantId, fn) : fn();

  if (method === "GET" && path === "/v1/accounts") {
    // Authed and scoped, deliberately: this enumerates which accounts a tenant
    // can act as and how healthy they are. It was briefly in the open section
    // above with health and openapi; the compiler caught it as a
    // use-before-declaration, which is the only reason the auth bypass did not
    // ship.
    if (typeof deps.accounts !== "function") return fail(503, "account pool unavailable");
    return ok(await run(() => deps.accounts!()));
  }

  if (method === "POST" && path === "/v1/accounts") {
    // Enroll an account from a session the CALLER already holds. This is what
    // makes the pool fillable without the Chrome Collector: the Collector only
    // exists to CAPTURE a storageState from a live browser, and a caller that
    // already has one (EngageMate has its connected Instagram session) does not
    // need it. The state is encrypted at rest before it touches the database.
    if (typeof deps.enrollAccount !== "function") return fail(503, "account pool unavailable");
    const body = (req.body ?? {}) as {
      platform?: unknown;
      label?: unknown;
      storageState?: unknown;
      proxy?: unknown;
    };
    if (typeof body.platform !== "string" || body.platform.length === 0) {
      return fail(400, "body requires a 'platform' string");
    }
    if (typeof body.label !== "string" || body.label.length === 0) {
      return fail(400, "body requires a 'label' string");
    }
    const state = body.storageState as { cookies?: unknown; origins?: unknown } | undefined;
    if (
      !state ||
      typeof state !== "object" ||
      !Array.isArray(state.cookies) ||
      !Array.isArray(state.origins)
    ) {
      return fail(400, "body requires a 'storageState' with cookies[] and origins[]");
    }
    if (body.proxy !== undefined && typeof body.proxy !== "string") {
      return fail(400, "'proxy' must be a string");
    }
    await run(() =>
      deps.enrollAccount!({
        platform: body.platform as string,
        label: body.label as string,
        storageState: { cookies: state.cookies as unknown[], origins: state.origins as unknown[] },
        ...(body.proxy ? { proxyUrl: body.proxy as string } : {}),
      }),
    );
    // Never echo the session back. Report only what was enrolled.
    return ok({ enrolled: { platform: body.platform, label: body.label } });
  }

  if (method === "DELETE" && path === "/v1/accounts") {
    if (typeof deps.deleteAccount !== "function") return fail(503, "account pool unavailable");
    const body = (req.body ?? {}) as { platform?: unknown; label?: unknown };
    if (typeof body.platform !== "string" || typeof body.label !== "string") {
      return fail(400, "body requires 'platform' and 'label' strings");
    }
    const removed = await run(() =>
      deps.deleteAccount!(body.platform as string, body.label as string),
    );
    if (removed === 0) return fail(404, "no such account");
    return ok({ deleted: { platform: body.platform, label: body.label } });
  }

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
    return ok(await run(() => deps.search(query, {
      ...(provider ? { provider } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
    })));
  }

  if (method === "POST" && path === "/v1/analyze") {
    const body = (req.body ?? {}) as {
      prompt?: unknown;
      sources?: unknown;
      format?: unknown;
      maxResults?: unknown;
    };
    if (typeof body.prompt !== "string" || body.prompt.trim().length === 0) {
      return fail(400, "body requires a 'prompt' string");
    }
    if (body.prompt.length > ANALYZE_MAX_PROMPT_CHARS) {
      return fail(400, `'prompt' must be at most ${ANALYZE_MAX_PROMPT_CHARS} characters`);
    }
    if (body.sources !== undefined && !Array.isArray(body.sources)) {
      return fail(400, "'sources' must be an array of HTTP(S) URLs");
    }
    const format = body.format ?? "json";
    if (format !== "json" && format !== "markdown" && format !== "table") {
      return fail(400, "'format' must be json, markdown, or table");
    }
    const maxResults = body.maxResults ?? ANALYZE_DEFAULT_MAX_RESULTS;
    if (
      typeof maxResults !== "number" ||
      !Number.isInteger(maxResults) ||
      maxResults < 1 ||
      maxResults > ANALYZE_MAX_RESULTS
    ) {
      return fail(400, `'maxResults' must be an integer from 1 to ${ANALYZE_MAX_RESULTS}`);
    }
    if (typeof deps.acquirePublicSource !== "function") {
      return fail(503, "safe source acquisition unavailable");
    }

    const withPermit = deps.withAnalyzePermit ?? ((task, signal) => analyzeWork.run(task, signal));
    let candidates: string[];
    if (Array.isArray(body.sources) && body.sources.length > 0) {
      candidates = body.sources.map(httpUrl).filter((url): url is string => url !== null);
      if (candidates.length !== body.sources.length) {
        return fail(400, "every source must be an HTTP(S) URL");
      }
    } else {
      const searchResponse = await withPermit(
        () => run(() => deps.search(body.prompt as string, {
          ...(req.signal ? { signal: req.signal } : {}),
        })),
        req.signal,
      );
      candidates = searchResultUrls(searchResponse);
    }

    const selected = [...new Set(candidates)].slice(0, maxResults);
    if (selected.length === 0) return fail(404, "no sources found for prompt");

    let retainedResultBytes = 0;
    const items = await mapWithConcurrency(selected, ANALYZE_CONCURRENCY, async (url): Promise<AnalyzeItem> => {
      try {
        if (req.signal?.aborted) throw req.signal.reason ?? new Error("request aborted");
        const acquired = await withPermit(() =>
          run(() => deps.acquirePublicSource!(url, {
            needle: body.prompt as string,
            ...(req.signal ? { signal: req.signal } : {}),
          })),
          req.signal,
        );
        const serialized = JSON.stringify(acquired.result);
        const resultBytes = Buffer.byteLength(serialized ?? "null");
        if (
          resultBytes > ANALYZE_MAX_RESULT_BYTES ||
          retainedResultBytes + resultBytes > ANALYZE_MAX_RESULT_BYTES
        ) {
          throw new Error("analyze result byte budget exceeded");
        }
        retainedResultBytes += resultBytes;
        return { url: acquired.url, ok: true, result: acquired.result };
      } catch (error) {
        console.error("rest-facade: analyze source failed", error);
        return { url, ok: false, error: "source acquisition failed" };
      }
    }, req.signal);

    const successes = items.filter((item): item is Extract<AnalyzeItem, { ok: true }> => item.ok);
    const failures = items.filter((item): item is Extract<AnalyzeItem, { ok: false }> => !item.ok);
    if (successes.length === 0) {
      return {
        status: 502,
        json: { error: "all source acquisitions failed", failures },
      };
    }

    return ok({
      prompt: body.prompt,
      format,
      sourcesChecked: items.length,
      sourcesSucceeded: successes.length,
      sourcesFailed: failures.length,
      sources: items.map((item) => item.url),
      failures,
      output: renderAnalyzeOutput(format, successes),
    });
  }

  if (method === "POST" && path === "/v1/instagram/discover") {
    const referenceUrl = (req.body as { referenceUrl?: unknown })?.referenceUrl;
    if (typeof referenceUrl !== "string" || referenceUrl.length === 0) {
      return fail(400, "body requires a 'referenceUrl' string");
    }
    const rawTerms = (req.body as { searchTerms?: unknown }).searchTerms;
    // Absent is fine and means "profile only" — the caller's first pass asks
    // for exactly that, before it has any terms to search with.
    if (rawTerms !== undefined && !Array.isArray(rawTerms)) {
      return fail(400, "'searchTerms' must be an array of strings");
    }
    const searchTerms = (rawTerms ?? []).filter((t): t is string => typeof t === "string" && t.length > 0);
    const rawLimit = (req.body as { limit?: unknown }).limit;
    if (rawLimit !== undefined && (typeof rawLimit !== "number" || !Number.isFinite(rawLimit) || rawLimit < 1)) {
      return fail(400, "'limit' must be a positive number");
    }
    // Bounded regardless of what the caller asks for: each candidate costs a
    // browser page load through a paid proxy.
    const limit = Math.min(Math.floor(rawLimit ?? 25), 100);
    return ok(await run(() => deps.instagramDiscover(referenceUrl, { searchTerms, limit })));
  }

  return fail(404, `no route for ${method} ${path}`);
}

/** Default request-body cap: 1 MiB. Bodies are bounded BEFORE auth. */
export const DEFAULT_MAX_BODY_BYTES = 1_048_576;

/** node:http adapter: read the JSON body (bounded), dispatch to handleRest, write the response. */
export function createRestFacade(
  deps: RestFacadeDeps,
  opts: { maxBodyBytes?: number } = {},
): (req: IncomingMessage, res: ServerResponse) => void {
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  return (req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false; // guards against acting twice after a 413 / stream error
    const requestAbort = new AbortController();
    const abort = () => requestAbort.abort(new Error("client disconnected"));

    // A stream error (aborted/reset connection) must not leak the socket.
    req.on("error", () => {
      done = true;
      abort();
    });
    req.once("aborted", abort);
    res.once?.("close", abort);

    req.on("data", (c: Buffer) => {
      if (done) return;
      size += c.length;
      if (size > maxBodyBytes) {
        // Reject BEFORE auth — an unauthenticated caller cannot stream unbounded
        // data into the heap. Stop reading and close the connection.
        done = true;
        writeJson(res, fail(413, "request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });

    req.on("end", () => {
      if (done) return;
      done = true;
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
            {
              method: req.method ?? "GET",
              path,
              headers: req.headers as Record<string, string | undefined>,
              body,
              signal: requestAbort.signal,
              ...(req.socket?.remoteAddress ? { remoteAddress: req.socket.remoteAddress } : {}),
            },
            deps,
          );
          writeJson(res, result);
        } catch (e) {
          // Never leak internals past the edge — log the real error, return generic.
          console.error("rest-facade: unhandled error", e);
          writeJson(res, fail(500, "internal error"));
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
