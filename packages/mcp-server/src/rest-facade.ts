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
import { z } from "zod";
import type { Cookie } from "@hypercrawl/bridge";
import { isLinkedInDomain, scrapeTimeoutMs, type HealthReport } from "@hypercrawl/core";
import { normalizeHost } from "@hypercrawl/registry";
import { parseSessionImport } from "./session-import.js";
import { parseLinkedInSeed, type LinkedInSessionSeeder } from "./linkedin-seed.js";
import { parseSiteSeedExtras, type SiteSessionSeeder } from "./site-seed.js";
import { runWithTenant } from "./tenant-context.js";
import { isQuotaExceeded, quotaErrorBody, type QuotaExceededError } from "./quota.js";
import { INSTAGRAM_PROFILE_URL_ERROR, InstagramReadError, isInstagramProfileUrl } from "./instagram-discovery.js";
import { publicCrawlInput } from "./public-crawl.js";
import { UnsafePublicUrl } from "./public-fetch.js";
import { egressRefusal } from "./egress-url.js";
import { SearchFailure } from "./search-measurement.js";
import { extensionEventsInput, type ExtensionSample } from "./extension-metrics.js";
import { isInstagramAccountsPath, isInstagramProxyPath } from "./instagram-accounts.js";

/** REST search returns a small, predictable page unless the caller opts in to more. */
export const REST_SEARCH_DEFAULT_MAX_RESULTS = 5;
export const REST_SEARCH_MAX_RESULTS = 20;
/** Caller-supplied task context is bounded and request-scoped. */
export const REST_SEARCH_MAX_CONTEXT = 2_000;

/**
 * Body of POST /v1/datasets, the Collector's "Scrape this page" upload. Rows are
 * flat records of short scalar values: the extension sends what the page shows,
 * never cookies, storage, form values, or raw HTML, and the server refuses
 * anything shaped otherwise. The whole body is capped at 1 MiB before auth.
 */
export const PAGE_DATASET_LIMITS = {
  rows: 2_000, fields: 64, keyChars: 64, valueChars: 4_000, titleChars: 300, urlChars: 2_048,
} as const;

const pageScalar = z.union([z.string().max(PAGE_DATASET_LIMITS.valueChars), z.number().finite(), z.boolean(), z.null()]);
const pageRow = z.record(z.string().min(1).max(PAGE_DATASET_LIMITS.keyChars), pageScalar)
  .refine((r) => Object.keys(r).length > 0 && Object.keys(r).length <= PAGE_DATASET_LIMITS.fields,
    `each row needs 1 to ${PAGE_DATASET_LIMITS.fields} fields`);
const pageUrl = z.string().max(PAGE_DATASET_LIMITS.urlChars).url()
  .refine((u) => /^https?:$/.test(new URL(u).protocol), "sourceUrl must be http(s)");

export const pageDatasetInput = z.object({
  sourceUrl: pageUrl,
  title: z.string().max(PAGE_DATASET_LIMITS.titleChars),
  kind: z.string().regex(/^[a-z0-9_-]{1,40}$/, "kind must be 1-40 lowercase letters, digits, - or _"),
  rows: z.array(pageRow).min(1).max(PAGE_DATASET_LIMITS.rows),
}).strict();

export type PageDatasetInput = z.infer<typeof pageDatasetInput>;

/** GET /v1/datasets/:id/items pages: 100 items unless the caller asks, never more than 1,000. */
export const REST_DATASET_ITEMS_DEFAULT_LIMIT = 100;
export const REST_DATASET_ITEMS_MAX_LIMIT = 1_000;

/** A dataset as GET /v1/datasets/:id reports it. expiresAt is null for datasets that never expire. */
export interface DatasetMeta {
  datasetId: string; name: string; runId: string; itemCount: number; expiresAt: string | null; createdAt: string;
}

const DATASET_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DATASET_PATH = /^\/v1\/datasets\/([^/]+)(\/items)?$/;

/** A non-negative decimal integer query value, or undefined when it is not one. */
function queryInt(raw: string): number | undefined {
  if (!/^\d{1,10}$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n <= 2_147_483_647 ? n : undefined;
}

/** The upload as stored: the dataset name is the page title, or its URL when untitled. */
export function parsePageDataset(body: unknown):
  { ok: true; value: PageDatasetInput & { name: string } } | { ok: false; error: string } {
  const parsed = pageDatasetInput.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `invalid dataset: ${issue?.path.join(".") || "body"} ${issue?.message ?? ""}`.trim() };
  }
  const name = parsed.data.title.trim() || parsed.data.sourceUrl;
  return { ok: true, value: { ...parsed.data, name: name.slice(0, PAGE_DATASET_LIMITS.titleChars) } };
}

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
  /**
   * Per-domain authenticated sessions, written by the Collector extension's
   * "Send to HyperCrawl" button. Crawls of that domain load them. Absent -> 503.
   */
  sessions?: {
    save: (
      domain: string,
      cookies: Cookie[],
    ) => Promise<{ domain: string; cookieCount: number; droppedOversized: string[] }>;
    list: () => Promise<Array<{ domain: string; cookieCount: number; savedAt: string }>>;
    /** Rows deleted (0 = not found). */
    remove: (domain: string) => Promise<number>;
    /** Mark exactly (domain, account) as living in a server browser profile. */
    markProfile?: (domain: string, account: string) => Promise<number>;
  };
  /**
   * Live sign-in check for a Collector push when this server has no site
   * profile to open. A sign-in page refuses the save before anything is stored.
   * Absent, and with no site profile either, the save is stored and reported
   * unverified so an older server does not pretend it checked.
   */
  verifySession?: (input: { domain: string; cookies: Cookie[] }) => Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Fired after a verified save. Domain, count, and time only. */
  onSessionSaved?: (notice: { domain: string; cookieCount: number; savedAt: string }) => void | Promise<void>;
  /** Keeps the ambient tenant's POST /v1/extension/events for hypercrawl_metrics. Absent -> 503. */
  recordExtensionAttempts?: (samples: ExtensionSample[]) => void;
  /**
   * "Save <site> login" for every other site: the login also goes into the
   * tenant's persistent (domain, account) server profile (site-seed.ts) before
   * the sessions row is written. Absent (no profile directory) -> sessions only.
   */
  siteSession?: SiteSessionSeeder;
  /** Opt-in "also use this login in the account pool": enrolls the saved login as a pool account. */
  enrollPool?: (input: { domain: string; account: string; cookies: unknown[] }) => Promise<{ platform: string; label: string }>;
  /**
   * "Save LinkedIn login": a LinkedIn POST /v1/sessions goes here and only
   * here, into the tenant's persistent server profile (linkedin-seed.ts).
   * Absent (HYPERCRAWL_LINKEDIN_PROFILE_DIR unset) -> 503.
   */
  linkedInSession?: LinkedInSessionSeeder;
  /**
   * Datasets of the ambient (API-key) tenant. `create` saves the Collector's
   * "Scrape this page" upload, which expires 72 hours later; `get` and `items`
   * read any of the tenant's datasets and answer null for one that is missing,
   * another tenant's, or expired. Absent -> 503.
   */
  pageDatasets?: {
    create: (input: PageDatasetInput & { name: string }) =>
      Promise<{ datasetId: string; itemCount: number; expiresAt: string }>;
    get: (datasetId: string) => Promise<DatasetMeta | null>;
    items: (datasetId: string, page: { limit: number; offset: number }) =>
      Promise<{ itemCount: number; items: Array<{ seq: number; data: unknown }> } | null>;
  };
  crawl: (
    url: string,
    opts: {
      format?: "markdown" | "html";
      waitUntil?: "load" | "domcontentloaded" | "networkidle";
      /** Caller timeout in ms. Omitted means no page clock. Short values are raised. */
      budgetMs?: number | null;
      signal?: AbortSignal;
    },
  ) => Promise<unknown>;
  /** Anonymous public GET only; absence fails closed without falling back to crawl. */
  crawlPublic?: (url: string) => Promise<{ url: string; markdown: string }>;
  search: (
    query: string,
    opts: { provider?: string; maxResults?: number; context?: string; cache?: boolean; signal?: AbortSignal },
  ) => Promise<unknown>;
  acquire: (url: string, opts: { intent?: "markdown" | "data"; signal?: AbortSignal }) => Promise<unknown>;
  /**
   * A platform reader by capability (the hypercrawl_platform tool over REST):
   * `{platform:"x", capability:"posts", url}` returns that profile's posts as
   * records. Unlike /v1/acquire it never guesses what the caller wants from a URL.
   */
  platform?: (req: { platform: string; capability: string; url: string; limit?: number; purpose?: string }) => Promise<unknown>;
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
  ) => Promise<{
    profile: Record<string, unknown>;
    /** Deprecated: always empty. HyperCrawl has no Instagram search to fill it. */
    candidates: Record<string, unknown>[];
    /** False when the read ran logged out (no healthy pooled account). */
    authenticated: boolean;
  }>;
  /** /v1/instagram/accounts*, the org-dedicated Instagram accounts (instagram-accounts.ts). */
  instagramAccounts?: (req: RestRequest) => Promise<RestResponse>;
  /**
   * Readiness: per-subsystem status for /v1/health. Optional so an embedder that
   * wires nothing still gets a truthful "unknown" rather than a fabricated green.
   */
  health?: () => Promise<HealthReport>;
  /** The OpenAPI document served at /v1/openapi.json. */
  openApiSpec: unknown;
  /**
   * Local-dev escape hatch: skip auth. Honored ONLY for loopback peers — a
   * request from a non-loopback address still requires a key even when this is
   * set, so flipping it on a public bind cannot open the surface. Never for prod.
   */
  authDisabled?: boolean;
  /**
   * Per-tenant quota admission, after auth and scope. A refusal is answered
   * 429 with Retry-After. The loopback bypass is admitted as tenant "local".
   */
  admit?: (tenantId: string, method: string, path: string) => Promise<QuotaExceededError | null>;
}

export interface RestRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: unknown;
  /** Parsed query string; a repeated key keeps its first value. */
  query?: Record<string, string | undefined>;
  /** Peer address (req.socket.remoteAddress); gates the authDisabled bypass. */
  remoteAddress?: string;
  /** Aborts queued and in-flight work when the HTTP client disconnects. */
  signal?: AbortSignal;
}

export interface RestResponse {
  status: number;
  json: unknown;
  headers?: Record<string, string>;
}

function quotaResponse(error: QuotaExceededError): RestResponse {
  return { status: 429, json: quotaErrorBody(error), headers: { "retry-after": String(error.retryAfterSec) } };
}

const ok = (json: unknown): RestResponse => ({ status: 200, json });
const fail = (status: number, message: string): RestResponse => ({ status, json: { error: message } });

/** Per-route permission scope. An empty/undefined key permission list = full access. */
const ROUTE_SCOPE: Record<string, string> = {
  "/v1/crawl": "crawl",
  "/v1/crawl/public": "crawl",
  "/v1/acquire": "acquire",
  // Same budget class as acquire: a structured read that may drive a pooled login.
  "/v1/platform": "acquire",
  "/v1/search": "search",
  // Discovery drives a real browser through a residential proxy, so it is
  // scoped separately from the cheap fetch routes: a key allowed to crawl is
  // not automatically allowed to spend proxy budget.
  "/v1/instagram/discover": "instagram",
  // Read-only pool state. Scoped separately because it answers "can this tenant
  // authenticate as anyone" -- useful to a caller, and not something a
  // crawl-only key should enumerate.
  "/v1/accounts": "accounts",
  // Writing a session lets later crawls act as that login, so a crawl-only key
  // must not be able to plant or read one.
  "/v1/sessions": "sessions",
  "/v1/datasets": "datasets",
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

/**
 * The caller's HyperCrawl API key.
 *
 * `x-api-key` is checked FIRST because `authorization` may not be ours. Behind
 * an authenticating proxy — Cloud Run with IAM, an API gateway — that header
 * already carries the platform's own token, and the two cannot share it. A
 * deployment that requires both auth layers sends the platform token in
 * `authorization` and the HyperCrawl key in `x-api-key`.
 *
 * `authorization: Bearer` still works and stays the default for direct callers.
 */
function bearer(headers: Record<string, string | undefined>): string | null {
  const apiKeyHeader = headers["x-api-key"] ?? headers["X-Api-Key"];
  if (apiKeyHeader && apiKeyHeader.length > 0) return apiKeyHeader;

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
  //
  // TWO PROBES, TWO QUESTIONS. `/v1/healthz` is LIVENESS: is this process up?
  // It answers a constant, which is the correct answer to that question and the
  // only thing the old shared handler could ever say.
  //
  // `/v1/health` is READINESS: can HyperCrawl actually do its job? It used to
  // answer the same constant, so it stayed green through a total outage --
  // 2026-09-10, egress proxy 407ing, every browser navigation hanging to its
  // 30s timeout, search/crawl/acquire all dead, probe green throughout. A
  // readiness endpoint that cannot fail is not a check, it is a decoration.
  // It now reports per-subsystem status and answers 503 when a critical one is
  // down, so an unhealthy server is unhealthy to anything that looks.
  if (method === "GET" && path === "/v1/healthz") return ok({ ok: true, status: "alive" });

  if (method === "GET" && path === "/v1/health") {
    if (!deps.health) {
      // Nothing wired a reporter. Say so rather than inventing a green light:
      // "I was not asked to check" and "I checked and all is well" are different
      // claims and only one of them is true here.
      return ok({ ok: true, status: "unknown", checks: {}, detail: "no readiness checks wired" });
    }
    const report = await deps.health();
    return { status: report.ok ? 200 : 503, json: report };
  }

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
  // Acting AS an Instagram account is its own scope, separate from reading it.
  // Reading an account's exit hands out proxy credentials, so it needs a key that
  // names instagram_proxy_read: never a full-access key, never the loopback bypass.
  if (isInstagramProxyPath(path) && !permissions?.includes("instagram_proxy_read")) {
    return fail(403, "api key not permitted for instagram_proxy_read");
  }
  const scope = isInstagramProxyPath(path) ? undefined
    : isInstagramAccountsPath(path) ? "instagram_actions"
    : DATASET_PATH.test(path) ? "datasets" : ROUTE_SCOPE[path];
  if (!loopbackBypass && scope && !permitted(permissions, scope)) {
    return fail(403, `api key not permitted for ${scope}`);
  }

  if (deps.admit) {
    const denied = await deps.admit(tenantId ?? "local", method, path);
    if (denied) return quotaResponse(denied);
  }

  // Run the matched operation under the resolved tenant.
  const run = <T>(fn: () => Promise<T>): Promise<T> =>
    tenantId ? runWithTenant(tenantId, fn, `${method} ${path}`) : fn();
  const signal = req.signal;

  if (isInstagramAccountsPath(path)) {
    if (typeof deps.instagramAccounts !== "function") return fail(503, "instagram accounts unavailable");
    return run(() => deps.instagramAccounts!(req));
  }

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

  if (method === "POST" && path === "/v1/sessions") {
    const domain = (req.body as { domain?: unknown } | undefined)?.domain;
    // LinkedIn never reaches the generic session store, configured or not.
    if (typeof domain === "string" && isLinkedInDomain(domain)) {
      if (!deps.linkedInSession) {
        return fail(503, "Saving a LinkedIn login is not enabled on this server (HYPERCRAWL_LINKEDIN_PROFILE_DIR is unset).");
      }
      const parsed = parseLinkedInSeed(req.body);
      if (!parsed.ok) return fail(400, parsed.error);
      const seeder = deps.linkedInSession;
      try {
        return ok({ saved: await run(() => seeder.seed(parsed.cookies, parsed.userAgent)) });
      } catch (err) {
        const status = (err as { status?: unknown }).status;
        return fail(typeof status === "number" ? status : 502, err instanceof Error ? err.message : "LinkedIn save failed");
      }
    }
  }

  if (path === "/v1/sessions" && ["GET", "POST", "DELETE"].includes(method)) {
    if (!deps.sessions) return fail(503, "session store unavailable");
    const sessions = deps.sessions;
    if (method === "GET") return ok({ sessions: await run(() => sessions.list()) });
    if (method === "POST") {
      const parsed = parseSessionImport(req.body);
      if (!parsed.ok) return fail(400, parsed.error);
      const extras = parseSiteSeedExtras(parsed.domain, req.body);
      if (!extras.ok) return fail(400, extras.error);
      // Refused before anything is saved when the server cannot enroll the account.
      const enrollRequested = (req.body as { enrollPool?: unknown } | undefined)?.enrollPool === true;
      // Diagnostic: domain and flags only, never cookies or keys.
      console.error(`hypercrawl: session save for ${parsed.domain}: enrollPool=${enrollRequested} hook=${Boolean(deps.enrollPool)}`);
      if (enrollRequested && !deps.enrollPool) return fail(503, "account pool enrollment is not enabled on this server");
      // A profile seed opens the site and refuses a sign-in page. Without one,
      // the injected checker does the same job before any row is written.
      let verify: { ok: true; method: "live" | "profile" } | { ok: false; reason: string };
      if (deps.siteSession) {
        verify = { ok: true, method: "profile" };
      } else if (deps.verifySession) {
        const check = deps.verifySession;
        const verdict = await run(() => check({ domain: parsed.domain, cookies: parsed.cookies }));
        if (!verdict.ok) return fail(422, verdict.reason || "verify failed");
        verify = { ok: true, method: "live" };
      } else {
        verify = { ok: false, reason: "live verification is not enabled on this server" };
      }
      // The profile first: a login the server cannot use is refused before any row changes.
      let profile: Awaited<ReturnType<SiteSessionSeeder["seed"]>> | undefined;
      if (deps.siteSession) {
        const seeder = deps.siteSession;
        try {
          profile = await run(() => seeder.seed(parsed.domain, parsed.cookies, extras.value));
        } catch (err) {
          const status = (err as { status?: unknown }).status;
          return fail(typeof status === "number" ? status : 502, err instanceof Error ? err.message : "saving the login failed");
        }
      }
      // Report counts only. The cookies are the login; they never leave again.
      const saved = await run(() => sessions.save(parsed.domain, parsed.cookies));
      if (profile && sessions.markProfile) {
        const mark = sessions.markProfile;
        await run(() => mark(parsed.domain, profile!.account));
      }
      if (verify.ok && deps.onSessionSaved) {
        const notify = deps.onSessionSaved;
        const savedAt = new Date().toISOString();
        try {
          await run(async () => { await notify({ domain: saved.domain, cookieCount: saved.cookieCount, savedAt }); });
          console.error(`hypercrawl: session.saved domain=${saved.domain} cookies=${saved.cookieCount} verified=true`);
        } catch (err) {
          console.error(`hypercrawl: session.saved notice failed for ${saved.domain}: ${err instanceof Error ? err.message : "unknown"}`);
        }
      }
      // The login is saved above; a refused enrollment reports why and leaves it saved.
      let pool: { platform: string; label: string } | undefined;
      if (enrollRequested && deps.enrollPool) {
        const enroll = deps.enrollPool;
        try {
          pool = await run(() => enroll({ domain: parsed.domain, account: profile?.account ?? "", cookies: parsed.cookies }));
        } catch (err) {
          const status = (err as { status?: unknown }).status;
          return fail(typeof status === "number" ? status : 502, err instanceof Error ? err.message : "account pool enrollment failed");
        }
      }
      return ok({ saved: { ...saved, ...(profile ? { profile } : {}) }, verify, ...(pool ? { pool } : {}) });
    }
    const domain = (req.body as { domain?: unknown } | undefined)?.domain;
    if (typeof domain !== "string" || domain.length === 0) return fail(400, "body requires a 'domain' string");
    const removed = await run(() => sessions.remove(normalizeHost(domain)));
    if (removed === 0) return fail(404, "no session for that domain");
    return ok({ deleted: { domain: normalizeHost(domain) } });
  }

  if (method === "POST" && path === "/v1/datasets") {
    if (!deps.pageDatasets) return fail(503, "dataset store unavailable");
    const parsed = parsePageDataset(req.body);
    if (!parsed.ok) return fail(400, parsed.error);
    const pageDatasets = deps.pageDatasets;
    const { datasetId, itemCount, expiresAt } = await run(() => pageDatasets.create(parsed.value));
    return ok({ datasetId, itemCount, expiresAt });
  }

  if (method === "POST" && path === "/v1/extension/events") {
    if (!deps.recordExtensionAttempts) return fail(503, "extension metrics unavailable");
    const parsed = extensionEventsInput.safeParse(req.body);
    if (!parsed.success) return fail(400, `invalid events: ${parsed.error.issues[0]?.path.join(".") || "body"} ${parsed.error.issues[0]?.message ?? ""}`.trim());
    const { events, version } = parsed.data;
    await run(async () => deps.recordExtensionAttempts!(events.map(({ flow, ...event }) => ({ name: flow, ...event, version }))));
    return ok({ recorded: events.length });
  }

  const datasetRead = method === "GET" ? DATASET_PATH.exec(path) : null;
  if (datasetRead) {
    if (!deps.pageDatasets) return fail(503, "dataset store unavailable");
    const datasets = deps.pageDatasets;
    const datasetId = datasetRead[1]!;
    // A malformed id names no dataset; answer like any other unknown id.
    if (!DATASET_ID.test(datasetId)) return fail(404, "no such dataset");
    if (!datasetRead[2]) {
      const found = await run(() => datasets.get(datasetId));
      return found ? ok(found) : fail(404, "no such dataset");
    }
    const rawLimit = req.query?.limit, rawOffset = req.query?.offset;
    const limit = rawLimit === undefined ? REST_DATASET_ITEMS_DEFAULT_LIMIT : queryInt(rawLimit);
    if (limit === undefined || limit < 1 || limit > REST_DATASET_ITEMS_MAX_LIMIT) {
      return fail(400, `'limit' must be an integer from 1 to ${REST_DATASET_ITEMS_MAX_LIMIT}`);
    }
    const offset = rawOffset === undefined ? 0 : queryInt(rawOffset);
    if (offset === undefined) return fail(400, "'offset' must be a non-negative integer");
    const page = await run(() => datasets.items(datasetId, { limit, offset }));
    return page ? ok({ datasetId, itemCount: page.itemCount, items: page.items }) : fail(404, "no such dataset");
  }

  if (method === "POST" && path === "/v1/crawl/public") {
    const parsed = publicCrawlInput.safeParse(req.body);
    if (!parsed.success) return fail(400, "body requires only a valid 'url' string of at most 2048 characters");
    if (!deps.crawlPublic) return fail(503, "public crawl unavailable");
    try {
      return ok(await run(() => deps.crawlPublic!(parsed.data.url)));
    } catch (error) {
      return fail(error instanceof UnsafePublicUrl ? 400 : 502,
        error instanceof Error ? error.message : "public crawl failed");
    }
  }

  if (method === "POST" && path === "/v1/crawl") {
    const url = requireUrl(req.body);
    if (!url) return fail(400, "body requires a 'url' string");
    const refusal = await egressRefusal(url);
    if (refusal) return fail(400, refusal);
    const body = req.body as {
      format?: "markdown" | "html";
      waitUntil?: "load" | "domcontentloaded" | "networkidle";
      budgetMs?: unknown;
    };
    const format = body.format;
    const waitUntil = body.waitUntil;
    const allowedWait = waitUntil === "load" || waitUntil === "domcontentloaded" || waitUntil === "networkidle";
    if (waitUntil !== undefined && !allowedWait) {
      return fail(400, "waitUntil must be load, domcontentloaded, or networkidle");
    }
    const budgetMs = scrapeTimeoutMs(body.budgetMs);
    if (budgetMs === "invalid") {
      return fail(400, "budgetMs must be a positive integer");
    }
    return ok(
      await run(() =>
        deps.crawl(url, {
          ...(format ? { format } : {}),
          ...(allowedWait ? { waitUntil } : {}),
          budgetMs,
          ...(signal ? { signal } : {}),
        }),
      ),
    );
  }

  if (method === "POST" && path === "/v1/acquire") {
    const url = requireUrl(req.body);
    if (!url) return fail(400, "body requires a 'url' string");
    const refusal = await egressRefusal(url);
    if (refusal) return fail(400, refusal);
    const intent = (req.body as { intent?: "markdown" | "data" }).intent;
    return ok(await run(() => deps.acquire(url, { ...(intent ? { intent } : {}), ...(signal ? { signal } : {}) })));
  }

  if (method === "POST" && path === "/v1/platform") {
    if (typeof deps.platform !== "function") return fail(503, "platform readers unavailable");
    const body = (req.body ?? {}) as { platform?: unknown; capability?: unknown; limit?: unknown; purpose?: unknown };
    const url = requireUrl(req.body);
    if (typeof body.platform !== "string" || !body.platform) return fail(400, "body requires a 'platform' string");
    if (typeof body.capability !== "string" || !body.capability) return fail(400, "body requires a 'capability' string");
    if (!url) return fail(400, "body requires a 'url' string");
    const refusal = await egressRefusal(url);
    if (refusal) return fail(400, refusal);
    if (body.limit !== undefined && (!Number.isInteger(body.limit) || (body.limit as number) < 1 || (body.limit as number) > 100)) {
      return fail(400, "'limit' must be an integer from 1 to 100");
    }
    if (body.purpose !== undefined && (typeof body.purpose !== "string" || body.purpose.length > 300)) {
      return fail(400, "'purpose' must be a string of at most 300 characters");
    }
    const platform = body.platform, capability = body.capability, limit = body.limit as number | undefined;
    const purpose = body.purpose as string | undefined;
    return ok(await run(() => deps.platform!({ platform, capability, url, ...(limit ? { limit } : {}), ...(purpose ? { purpose } : {}) })));
  }

  if (method === "POST" && path === "/v1/search") {
    const body = (req.body ?? {}) as {
      query?: unknown;
      provider?: unknown;
      maxResults?: unknown;
      context?: unknown;
      cache?: unknown;
    };
    const query = body.query;
    if (typeof query !== "string" || query.trim().length === 0) {
      return fail(400, "body requires a non-empty 'query' string");
    }
    if (body.provider !== undefined && typeof body.provider !== "string") {
      return fail(400, "'provider' must be a string");
    }
    if (body.context !== undefined &&
      (typeof body.context !== "string" || body.context.trim().length > REST_SEARCH_MAX_CONTEXT)) {
      return fail(400, `'context' must be a string no longer than ${REST_SEARCH_MAX_CONTEXT} characters`);
    }
    if (body.cache !== undefined && typeof body.cache !== "boolean") {
      return fail(400, "'cache' must be a boolean");
    }
    const provider = body.provider as string | undefined;
    const maxResults = body.maxResults === undefined ? REST_SEARCH_DEFAULT_MAX_RESULTS : body.maxResults;
    if (
      typeof maxResults !== "number" ||
      !Number.isInteger(maxResults) ||
      maxResults < 1 ||
      maxResults > REST_SEARCH_MAX_RESULTS
    ) {
      return fail(400, `'maxResults' must be a positive integer no greater than ${REST_SEARCH_MAX_RESULTS}`);
    }
    return ok(await run(() => deps.search(query, {
      ...(provider ? { provider } : {}),
      maxResults,
      ...(typeof body.context === "string" && body.context.trim() ? { context: body.context.trim() } : {}),
      ...(body.cache !== undefined ? { cache: body.cache as boolean } : {}),
      ...(signal ? { signal } : {}),
    })));
  }

  if (method === "POST" && path === "/v1/instagram/discover") {
    const referenceUrl = (req.body as { referenceUrl?: unknown })?.referenceUrl;
    if (typeof referenceUrl !== "string" || referenceUrl.length === 0) {
      return fail(400, "body requires a 'referenceUrl' string");
    }
    if (!isInstagramProfileUrl(referenceUrl)) return fail(400, INSTAGRAM_PROFILE_URL_ERROR);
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
    try {
      return ok(await run(() => deps.instagramDiscover(referenceUrl, { searchTerms, limit })));
    } catch (e) {
      if (!(e instanceof InstagramReadError)) throw e;
      return { status: 502, json: { error: e.message, code: e.code, retryable: e.retryable } };
    }
  }

  return fail(404, `no route for ${method} ${path}`);
}

/** Default request-body cap: 1 MiB. Bodies are bounded BEFORE auth. */
export const DEFAULT_MAX_BODY_BYTES = 1_048_576;

/** node:http adapter: read the JSON body (bounded), dispatch to handleRest, write the response. */
export function createRestFacade(
  deps: RestFacadeDeps,
  opts: { maxBodyBytes?: number } = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1)
    throw new RangeError("REST body limit must be a positive safe integer");
  return (req, res) => new Promise<void>((resolve) => {
    const requestAbort = new AbortController();
    const abortRequest = (reason: Error): void => {
      if (!requestAbort.signal.aborted) requestAbort.abort(reason);
    };
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false; // guards against acting twice after a 413 / stream error

    // A stream error (aborted/reset connection) must not leak the socket.
    req.on("error", () => {
      abortRequest(new Error("client request failed"));
      if (!done) { done = true; resolve(); }
    });
    req.on("aborted", () => {
      abortRequest(new Error("client disconnected"));
      if (!done) { done = true; resolve(); }
    });
    res.once?.("close", () => {
      if (!res.writableEnded) abortRequest(new Error("client disconnected"));
    });

    req.on("data", (c: Buffer) => {
      if (done) return;
      size += c.length;
      if (size > maxBodyBytes) {
        // Reject BEFORE auth — an unauthenticated caller cannot stream unbounded
        // data into the heap. Stop reading and close the connection.
        done = true;
        abortRequest(new Error("request body too large"));
        writeJson(res, fail(413, "request body too large"));
        req.destroy();
        resolve();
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
        if (raw && !isJsonContentType(req.headers["content-type"])) {
          // A browser can POST text/plain or form bodies cross-origin without a
          // preflight; requiring application/json closes that CSRF path.
          writeJson(res, fail(415, "request body must be application/json"));
          return;
        }
        if (raw) {
          try {
            body = JSON.parse(raw);
          } catch {
            writeJson(res, fail(400, "invalid JSON body"));
            return;
          }
        }
        const rawUrl = req.url ?? "";
        const q = rawUrl.indexOf("?");
        const path = q === -1 ? rawUrl : rawUrl.slice(0, q);
        const search = q === -1 ? "" : rawUrl.slice(q + 1);
        const query: Record<string, string> = Object.create(null);
        for (const [k, v] of new URLSearchParams(search)) if (!Object.hasOwn(query, k)) query[k] = v;
        try {
          const result = await handleRest(
            {
              method: req.method ?? "GET",
              path,
              headers: req.headers as Record<string, string | undefined>,
              body,
              query,
              ...(req.socket?.remoteAddress ? { remoteAddress: req.socket.remoteAddress } : {}),
              signal: requestAbort.signal,
            },
            deps,
          );
          writeJson(res, result);
        } catch (e) {
          // Never leak internals past the edge — log the real error, return generic.
          if (isQuotaExceeded(e)) {
            writeJson(res, quotaResponse(e));
            return;
          }
          console.error("rest-facade: unhandled error", e);
          if (e instanceof SearchFailure) {
            writeJson(res, { status: 503, json: { code: "SEARCH_UNAVAILABLE", error: "Search providers could not return verified results. Try again later.", blocked: true, ...e.diagnostics } });
          } else {
            writeJson(res, fail(500, "internal error"));
          }
        }
      })().catch(() => {
        // The request owner still observes completion after a response disconnect.
      }).finally(resolve);
    });
  });
}

/** True for application/json and application/*+json (parameters such as charset allowed). */
export function isJsonContentType(value: string | string[] | undefined): boolean {
  const v = (Array.isArray(value) ? value[0] : value)?.split(";")[0]?.trim().toLowerCase() ?? "";
  return v === "application/json" || /^application\/[a-z0-9.+-]+\+json$/.test(v);
}

function writeJson(res: ServerResponse, r: RestResponse): void {
  if (res.headersSent) return;
  res.statusCode = r.status;
  res.setHeader("content-type", "application/json");
  for (const [name, value] of Object.entries(r.headers ?? {})) res.setHeader(name, value);
  res.end(JSON.stringify(r.json));
}
