/**
 * Per-tenant quotas: requests per minute (token bucket), concurrent browser
 * contexts, and USD spend per UTC day.
 *
 * Where each limit is enforced:
 * - requests/min: every HTTP MCP POST, every authed /v1 request and every stdio
 *   `tools/call`. Shared across replicas through `hypercrawl.tenant_rate_buckets`
 *   when Postgres backs the quota store; process memory otherwise.
 * - USD/day: refused at admission once the day's spend reaches the cap, and the
 *   acquire runner clamps each acquire's `maxUsd` to what is left of the day.
 *   Spend = synchronous acquire spend (`hypercrawl.tenant_spend_daily`, fed by the
 *   acquire metric) + the cost of async runs that finished today (`runs.cost_usd`).
 * - browser contexts: counted per replica (a context is a process-local
 *   Chromium handle). Interactive sessions fail fast; rendered fetches wait up to
 *   HYPERCRAWL_QUOTA_CONTEXT_WAIT_MS for a slot.
 *
 * A limit of 0 means unlimited. Limits come from env defaults, then the
 * HYPERCRAWL_QUOTA_OVERRIDES JSON, then a `hypercrawl.tenant_quotas` row.
 *
 * Quota storage failures fail OPEN (logged, rate-limited): a database blip must
 * not take the whole service down. The per-acquire `maxUsd` cap still bounds
 * any one call.
 */
import type { ServerResponse } from "node:http";
import { sql } from "drizzle-orm";
import { withTenantContext, type Db } from "@hypercrawl/db";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

export interface QuotaLimits {
  /** Token refill per minute; 0 = unlimited. */
  requestsPerMinute: number;
  /** Bucket capacity; 0 = same as requestsPerMinute. */
  burst: number;
  /** Concurrent browser contexts per replica; 0 = unlimited. */
  maxBrowserContexts: number;
  /** USD per UTC day; 0 = unlimited. */
  usdPerDay: number;
}

export type QuotaKind = "requests_per_minute" | "browser_contexts" | "usd_per_day";

/** Thrown (or returned) when a tenant is over a quota. `status` maps it to HTTP 429. */
export class QuotaExceededError extends Error {
  readonly code = "quota_exceeded";
  readonly status = 429;
  constructor(
    readonly kind: QuotaKind,
    readonly limit: number,
    readonly retryAfterSec: number,
    message?: string,
  ) {
    super(message ?? defaultMessage(kind, limit, retryAfterSec));
    this.name = "QuotaExceededError";
  }
}

function defaultMessage(kind: QuotaKind, limit: number, retryAfterSec: number): string {
  switch (kind) {
    case "requests_per_minute":
      return `quota_exceeded: request rate limit of ${limit}/min reached for this tenant; retry after ${retryAfterSec}s.`;
    case "browser_contexts":
      return `quota_exceeded: ${limit} concurrent browser contexts are already open for this tenant; close one (hypercrawl_browser_close) or retry after ${retryAfterSec}s.`;
    case "usd_per_day":
      return `quota_exceeded: daily spend cap of $${limit} reached for this tenant; it resets at 00:00 UTC (in ${retryAfterSec}s).`;
  }
}

export function isQuotaExceeded(error: unknown): error is QuotaExceededError {
  return error instanceof QuotaExceededError ||
    (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "quota_exceeded" &&
      typeof (error as { retryAfterSec?: unknown }).retryAfterSec === "number");
}

/** JSON body for a 429. */
export function quotaErrorBody(error: QuotaExceededError): Record<string, unknown> {
  return { error: "quota_exceeded", kind: error.kind, limit: error.limit, retryAfterSec: error.retryAfterSec, message: error.message };
}

/** Write a 429 with Retry-After. `jsonrpcId` wraps the body as a JSON-RPC error for /mcp. */
export function sendQuotaExceeded(res: ServerResponse, error: QuotaExceededError, jsonrpcId?: string | number | null): void {
  if (res.headersSent) return;
  res.statusCode = 429;
  res.setHeader("retry-after", String(error.retryAfterSec));
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(jsonrpcId === undefined
    ? quotaErrorBody(error)
    : { jsonrpc: "2.0", error: { code: -32029, message: error.message, data: quotaErrorBody(error) }, id: jsonrpcId }));
}

/** MCP tool result for stdio, where there is no HTTP status to carry the refusal. */
export function quotaToolResult(error: QuotaExceededError): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return { content: [{ type: "text", text: JSON.stringify(quotaErrorBody(error)) }], isError: true };
}

// ---------------------------------------------------------------------------
// Backends
// ---------------------------------------------------------------------------

export type TokenResult = { ok: true } | { ok: false; retryAfterSec: number };

export interface QuotaBackend {
  readonly kind: "memory" | "postgres";
  /** Take one token from the tenant's bucket. */
  takeToken(tenantId: string, capacity: number, perSecond: number): Promise<TokenResult>;
  /** Spend so far in the UTC day that starts at `dayStart`. */
  spentSince(tenantId: string, day: string, dayStart: Date): Promise<number>;
  recordSpend(tenantId: string, usd: number, day: string): Promise<void>;
  /** Stored per-tenant overrides, or null. */
  overrides(tenantId: string): Promise<Partial<QuotaLimits> | null>;
}

export class MemoryQuotaBackend implements QuotaBackend {
  readonly kind = "memory" as const;
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly spend = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}

  async takeToken(tenantId: string, capacity: number, perSecond: number): Promise<TokenResult> {
    const t = this.now();
    const b = this.buckets.get(tenantId) ?? { tokens: capacity, at: t };
    const tokens = Math.min(capacity, b.tokens + Math.max(0, t - b.at) / 1000 * perSecond);
    if (tokens >= 1) {
      this.buckets.set(tenantId, { tokens: tokens - 1, at: t });
      return { ok: true };
    }
    this.buckets.set(tenantId, { tokens, at: t });
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((1 - tokens) / perSecond)) };
  }

  async spentSince(tenantId: string, day: string): Promise<number> {
    return this.spend.get(`${tenantId}\u0000${day}`) ?? 0;
  }

  async recordSpend(tenantId: string, usd: number, day: string): Promise<void> {
    const key = `${tenantId}\u0000${day}`;
    this.spend.set(key, (this.spend.get(key) ?? 0) + usd);
    // Keep only today's entries for each tenant.
    for (const k of this.spend.keys()) if (k.startsWith(`${tenantId}\u0000`) && k !== key) this.spend.delete(k);
  }

  async overrides(_tenantId?: string): Promise<Partial<QuotaLimits> | null> {
    return null;
  }
}

type TenantRunner = <T>(tenantId: string, fn: (db: Db) => Promise<T>) => Promise<T>;

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  return ((result as { rows?: unknown[] }).rows ?? []) as Array<Record<string, unknown>>;
}

/**
 * Postgres-backed buckets and spend, so every replica sees one limit. Each call
 * runs inside the tenant's RLS context (withTenantContext), one statement per
 * decision: the bucket refill-and-take is a single upsert, atomic under the row lock.
 */
export class PostgresQuotaBackend implements QuotaBackend {
  readonly kind = "postgres" as const;
  constructor(private readonly inTenant: TenantRunner = withTenantContext) {}

  async takeToken(tenantId: string, capacity: number, perSecond: number): Promise<TokenResult> {
    return this.inTenant(tenantId, async (db) => {
      const refill = sql`LEAST(${capacity}::double precision, b.tokens + GREATEST(0, EXTRACT(EPOCH FROM (clock_timestamp() - b.refilled_at))) * ${perSecond}::double precision)`;
      const taken = rowsOf(await db.execute(sql`
        INSERT INTO hypercrawl.tenant_rate_buckets AS b (tenant_id, tokens, refilled_at)
        VALUES (${tenantId}, ${capacity - 1}::double precision, clock_timestamp())
        ON CONFLICT (tenant_id) DO UPDATE SET tokens = ${refill} - 1, refilled_at = clock_timestamp()
        WHERE ${refill} >= 1
        RETURNING tokens`));
      if (taken.length > 0) return { ok: true } as const;
      const current = rowsOf(await db.execute(sql`
        SELECT ${refill} AS tokens FROM hypercrawl.tenant_rate_buckets b WHERE b.tenant_id = ${tenantId}`));
      const tokens = Number(current[0]?.tokens ?? 0);
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil((1 - tokens) / perSecond)) } as const;
    });
  }

  async spentSince(tenantId: string, day: string, dayStart: Date): Promise<number> {
    return this.inTenant(tenantId, async (db) => {
      const rows = rowsOf(await db.execute(sql`
        SELECT
          COALESCE((SELECT usd FROM hypercrawl.tenant_spend_daily WHERE tenant_id = ${tenantId} AND day = ${day}::date), 0)
          + COALESCE((SELECT SUM(cost_usd) FROM hypercrawl.runs
                      WHERE tenant_id = ${tenantId} AND COALESCE(finished_at, started_at, created_at) >= ${dayStart.toISOString()}::timestamptz), 0)
          AS usd`));
      return Number(rows[0]?.usd ?? 0);
    });
  }

  async recordSpend(tenantId: string, usd: number, day: string): Promise<void> {
    await this.inTenant(tenantId, (db) => db.execute(sql`
      INSERT INTO hypercrawl.tenant_spend_daily AS s (tenant_id, day, usd, updated_at)
      VALUES (${tenantId}, ${day}::date, ${usd}, now())
      ON CONFLICT (tenant_id, day) DO UPDATE SET usd = s.usd + excluded.usd, updated_at = now()`));
  }

  async overrides(tenantId: string): Promise<Partial<QuotaLimits> | null> {
    return this.inTenant(tenantId, async (db) => {
      const rows = rowsOf(await db.execute(sql`
        SELECT requests_per_minute, burst, max_browser_contexts, usd_per_day
        FROM hypercrawl.tenant_quotas WHERE tenant_id = ${tenantId}`));
      const r = rows[0];
      if (!r) return null;
      const out: Partial<QuotaLimits> = {};
      if (r.requests_per_minute != null) out.requestsPerMinute = Number(r.requests_per_minute);
      if (r.burst != null) out.burst = Number(r.burst);
      if (r.max_browser_contexts != null) out.maxBrowserContexts = Number(r.max_browser_contexts);
      if (r.usd_per_day != null) out.usdPerDay = Number(r.usd_per_day);
      return out;
    });
  }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

type Env = Record<string, string | undefined>;

export const UNLIMITED: QuotaLimits = { requestsPerMinute: 0, burst: 0, maxBrowserContexts: 0, usdPerDay: 0 };

function nonNegative(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const LIMIT_KEYS = ["requestsPerMinute", "burst", "maxBrowserContexts", "usdPerDay"] as const;

function cleanLimits(value: unknown): Partial<QuotaLimits> {
  const out: Partial<QuotaLimits> = {};
  if (!value || typeof value !== "object") return out;
  for (const key of LIMIT_KEYS) {
    const v = (value as Record<string, unknown>)[key];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[key] = v;
  }
  return out;
}

export interface QuotaConfig {
  defaults: QuotaLimits;
  overrides: Record<string, Partial<QuotaLimits>>;
  contextWaitMs: number;
  store: "auto" | "memory" | "postgres";
}

export function loadQuotaConfig(env: Env = process.env): QuotaConfig {
  const rpm = nonNegative(env.HYPERCRAWL_QUOTA_REQUESTS_PER_MINUTE, 0);
  let overrides: Record<string, Partial<QuotaLimits>> = {};
  const raw = env.HYPERCRAWL_QUOTA_OVERRIDES?.trim();
  if (raw) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new Error("HYPERCRAWL_QUOTA_OVERRIDES must be a JSON object of tenant id -> limits"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("HYPERCRAWL_QUOTA_OVERRIDES must be a JSON object of tenant id -> limits");
    }
    overrides = Object.fromEntries(Object.entries(parsed).map(([tenant, limits]) => [tenant, cleanLimits(limits)]));
  }
  const store = env.HYPERCRAWL_QUOTA_STORE;
  return {
    defaults: {
      requestsPerMinute: rpm,
      burst: nonNegative(env.HYPERCRAWL_QUOTA_BURST, 0),
      maxBrowserContexts: Math.floor(nonNegative(env.HYPERCRAWL_QUOTA_BROWSER_CONTEXTS, 0)),
      usdPerDay: nonNegative(env.HYPERCRAWL_QUOTA_USD_PER_DAY, 0),
    },
    overrides,
    contextWaitMs: nonNegative(env.HYPERCRAWL_QUOTA_CONTEXT_WAIT_MS, 10_000),
    store: store === "memory" || store === "postgres" ? store : "auto",
  };
}

// ---------------------------------------------------------------------------
// Enforcement
// ---------------------------------------------------------------------------

export interface TenantQuotasOptions {
  defaults?: QuotaLimits;
  overrides?: Record<string, Partial<QuotaLimits>>;
  backend?: QuotaBackend;
  now?: () => number;
  /** How long a waiting context acquire may wait (rendered fetches). */
  contextWaitMs?: number;
  /** How long a tenant's resolved limits are cached. */
  cacheMs?: number;
  /** Storage failures (quota fails open). */
  onError?: (error: unknown) => void;
}

const DAY_MS = 86_400_000;

export class TenantQuotas {
  readonly backend: QuotaBackend;
  private readonly defaults: QuotaLimits;
  private readonly overrides: Record<string, Partial<QuotaLimits>>;
  private readonly now: () => number;
  private readonly contextWaitMs: number;
  private readonly cacheMs: number;
  private readonly onError: (error: unknown) => void;
  private readonly cache = new Map<string, { limits: QuotaLimits; until: number }>();
  private readonly contexts = new Map<string, number>();
  private readonly waiters = new Map<string, Array<() => void>>();

  constructor(opts: TenantQuotasOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.backend = opts.backend ?? new MemoryQuotaBackend(this.now);
    this.defaults = opts.defaults ?? UNLIMITED;
    this.overrides = opts.overrides ?? {};
    this.contextWaitMs = opts.contextWaitMs ?? 10_000;
    this.cacheMs = opts.cacheMs ?? 30_000;
    let lastLog = 0;
    this.onError = opts.onError ?? ((error) => {
      const t = Date.now();
      if (t - lastLog < 60_000) return;
      lastLog = t;
      console.error(`hypercrawl: quota store unavailable, admitting (fail open): ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** True when some limit could apply (an override or a non-zero default exists, or limits live in the DB). */
  get mayLimit(): boolean {
    return this.backend.kind === "postgres" || Object.keys(this.overrides).length > 0 ||
      LIMIT_KEYS.some((k) => this.defaults[k] > 0);
  }

  async limitsFor(tenantId: string): Promise<QuotaLimits> {
    const t = this.now();
    const hit = this.cache.get(tenantId);
    if (hit && hit.until > t) return hit.limits;
    let stored: Partial<QuotaLimits> | null = null;
    try { stored = await this.backend.overrides(tenantId); } catch (error) { this.onError(error); }
    const limits = { ...this.defaults, ...this.overrides[tenantId], ...stored };
    this.cache.set(tenantId, { limits, until: t + this.cacheMs });
    return limits;
  }

  /** Drop cached limits (after an operator changes an override). */
  invalidate(tenantId?: string): void {
    if (tenantId) this.cache.delete(tenantId); else this.cache.clear();
  }

  /** Take one request token. Returns the refusal, or null when admitted. */
  async admitRequest(tenantId: string): Promise<QuotaExceededError | null> {
    const limits = await this.limitsFor(tenantId);
    if (limits.requestsPerMinute <= 0) return null;
    const capacity = Math.max(1, limits.burst > 0 ? limits.burst : limits.requestsPerMinute);
    let result: TokenResult;
    try {
      result = await this.backend.takeToken(tenantId, capacity, limits.requestsPerMinute / 60);
    } catch (error) {
      this.onError(error);
      return null;
    }
    return result.ok ? null : new QuotaExceededError("requests_per_minute", limits.requestsPerMinute, result.retryAfterSec);
  }

  private day(): { day: string; start: Date; retryAfterSec: number } {
    const t = this.now();
    const startMs = Math.floor(t / DAY_MS) * DAY_MS;
    return {
      day: new Date(startMs).toISOString().slice(0, 10),
      start: new Date(startMs),
      retryAfterSec: Math.max(1, Math.ceil((startMs + DAY_MS - t) / 1000)),
    };
  }

  /**
   * USD left today, or undefined when the tenant has no daily cap.
   * Throws QuotaExceededError when nothing is left.
   */
  async remainingUsd(tenantId: string): Promise<number | undefined> {
    const limits = await this.limitsFor(tenantId);
    if (limits.usdPerDay <= 0) return undefined;
    const { day, start, retryAfterSec } = this.day();
    let spent = 0;
    try { spent = await this.backend.spentSince(tenantId, day, start); } catch (error) { this.onError(error); return undefined; }
    const left = limits.usdPerDay - spent;
    if (left <= 1e-9) throw new QuotaExceededError("usd_per_day", limits.usdPerDay, retryAfterSec);
    return left;
  }

  /** The daily-spend refusal, or null. */
  async checkSpend(tenantId: string): Promise<QuotaExceededError | null> {
    try { await this.remainingUsd(tenantId); return null; } catch (error) {
      if (isQuotaExceeded(error)) return error;
      throw error;
    }
  }

  async recordSpend(tenantId: string, usd: number): Promise<void> {
    if (!Number.isFinite(usd) || usd <= 0) return;
    try { await this.backend.recordSpend(tenantId, usd, this.day().day); } catch (error) { this.onError(error); }
  }

  activeContexts(tenantId: string): number {
    return this.contexts.get(tenantId) ?? 0;
  }

  /** The refusal a new context would get right now, without taking a slot. */
  async contextsFull(tenantId: string): Promise<QuotaExceededError | null> {
    const { maxBrowserContexts } = await this.limitsFor(tenantId);
    return maxBrowserContexts > 0 && this.activeContexts(tenantId) >= maxBrowserContexts
      ? new QuotaExceededError("browser_contexts", maxBrowserContexts, 5)
      : null;
  }

  /**
   * Take a browser-context slot; the returned function releases it (idempotent).
   * `wait: true` queues up to contextWaitMs for a slot, else fails fast.
   */
  async acquireContext(tenantId: string, opts: { wait?: boolean } = {}): Promise<() => void> {
    const { maxBrowserContexts: limit } = await this.limitsFor(tenantId);
    const deadline = Date.now() + (opts.wait ? this.contextWaitMs : 0);
    while (limit > 0 && this.activeContexts(tenantId) >= limit) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new QuotaExceededError("browser_contexts", limit, 5);
      await new Promise<void>((resolve) => {
        const queue = this.waiters.get(tenantId) ?? [];
        const wake = (): void => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          const q = this.waiters.get(tenantId);
          const i = q?.indexOf(wake) ?? -1;
          if (q && i >= 0) q.splice(i, 1);
          resolve();
        }, remaining);
        timer.unref?.();
        queue.push(wake);
        this.waiters.set(tenantId, queue);
      });
    }
    this.contexts.set(tenantId, this.activeContexts(tenantId) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = this.activeContexts(tenantId) - 1;
      if (n > 0) this.contexts.set(tenantId, n); else this.contexts.delete(tenantId);
      const q = this.waiters.get(tenantId);
      const next = q?.shift();
      if (q && q.length === 0) this.waiters.delete(tenantId);
      next?.();
    };
  }

  /** Run `fn` holding a context slot (waits for one). */
  async withContext<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
    const release = await this.acquireContext(tenantId, { wait: true });
    try { return await fn(); } finally { release(); }
  }
}

/** Build the process quota enforcer from env. Postgres when DATABASE_URL is set (store=auto). */
export function createTenantQuotas(env: Env = process.env, opts: Omit<TenantQuotasOptions, "defaults" | "overrides" | "contextWaitMs"> = {}): TenantQuotas {
  const config = loadQuotaConfig(env);
  const usePg = config.store === "postgres" || (config.store === "auto" && !!env.DATABASE_URL);
  return new TenantQuotas({
    ...opts,
    defaults: config.defaults,
    overrides: config.overrides,
    contextWaitMs: config.contextWaitMs,
    backend: opts.backend ?? (usePg ? new PostgresQuotaBackend() : undefined),
  });
}

// ---------------------------------------------------------------------------
// Admission helpers for each surface
// ---------------------------------------------------------------------------

interface ToolCall { name: string; args: Record<string, unknown> }

function toolCalls(body: unknown): ToolCall[] {
  const messages = Array.isArray(body) ? body : [body];
  const calls: ToolCall[] = [];
  for (const m of messages) {
    if (!m || typeof m !== "object" || (m as { method?: unknown }).method !== "tools/call") continue;
    const params = (m as { params?: { name?: unknown; arguments?: unknown } }).params;
    if (typeof params?.name !== "string") continue;
    const args = params.arguments && typeof params.arguments === "object" ? params.arguments as Record<string, unknown> : {};
    calls.push({ name: params.name, args });
  }
  return calls;
}

/** Tools that open a long-lived browser context. */
function opensBrowserSession(call: ToolCall): boolean {
  return call.name === "hypercrawl_browser_open" || (call.name === "hypercrawl_browser" && call.args.action === "open");
}

/** Tools that can spend USD (model or paid-rung escalation). Free tools stay usable after the cap. */
const SPEND_TOOL = /^hypercrawl_(acquire|crawl|agent|apply|extract|generate|research|platform|data|search_and_extract)/;

/**
 * Admission for one HTTP MCP POST body or stdio message: rate first (every
 * POST costs one token), then daily spend for spend-capable tools, then a
 * fast-fail browser-context check for session opens.
 */
export async function admitMcp(quotas: TenantQuotas, tenantId: string, body: unknown): Promise<QuotaExceededError | null> {
  const rate = await quotas.admitRequest(tenantId);
  if (rate) return rate;
  const calls = toolCalls(body);
  if (calls.some((c) => SPEND_TOOL.test(c.name))) {
    const spend = await quotas.checkSpend(tenantId);
    if (spend) return spend;
  }
  if (calls.some(opensBrowserSession)) {
    const full = await quotas.contextsFull(tenantId);
    if (full) return full;
  }
  return null;
}

/** /v1 routes that can spend USD. */
const SPEND_ROUTE = new Set(["/v1/acquire", "/v1/crawl", "/v1/platform", "/v1/instagram/discover", "/v1/runs"]);

/** Admission for one authed /v1 request. */
export async function admitRest(quotas: TenantQuotas, tenantId: string, method: string, path: string): Promise<QuotaExceededError | null> {
  const rate = await quotas.admitRequest(tenantId);
  if (rate) return rate;
  if (method !== "GET" && SPEND_ROUTE.has(path)) return quotas.checkSpend(tenantId);
  return null;
}

/** First JSON-RPC id in a body, for wrapping a 429 as a JSON-RPC error. */
export function jsonRpcId(body: unknown): string | number | null {
  const first = Array.isArray(body) ? body[0] : body;
  const id = (first as { id?: unknown } | undefined)?.id;
  return typeof id === "string" || typeof id === "number" ? id : null;
}

/**
 * Gate a stdio transport: a refused `tools/call` is answered with a tool error
 * without reaching the server. Messages are admitted in arrival order.
 */
export function quotaGatedTransport(inner: Transport, quotas: TenantQuotas, tenantOf: () => string): Transport {
  let queue: Promise<void> = Promise.resolve();
  const outer: Transport = {
    start: async () => {
      inner.onclose = () => outer.onclose?.();
      inner.onerror = (error) => outer.onerror?.(error);
      inner.onmessage = (message, extra) => {
        queue = queue.then(async () => {
          const m = message as { method?: unknown; id?: unknown };
          if (m.method === "tools/call" && (typeof m.id === "string" || typeof m.id === "number")) {
            let denied: QuotaExceededError | null = null;
            try { denied = await admitMcp(quotas, tenantOf(), message); } catch { denied = null; }
            if (denied) {
              await inner.send({ jsonrpc: "2.0", id: m.id, result: quotaToolResult(denied) } as JSONRPCMessage);
              return;
            }
          }
          outer.onmessage?.(message, extra as never);
        }).catch((error: unknown) => outer.onerror?.(error instanceof Error ? error : new Error(String(error))));
      };
      await inner.start();
    },
    send: (message, options) => inner.send(message, options),
    close: () => inner.close(),
  };
  return outer;
}

/** Minimal shape of the browser session store this module limits. */
interface SessionStoreLike {
  open(opts: unknown, tenantId?: string, ...rest: unknown[]): Promise<string>;
  close(id: string, tenantId?: string): Promise<boolean>;
}

/**
 * Count interactive browser sessions against the tenant's context limit.
 * Patches the store instance so sweep/closeAll (which call `this.close`) release too.
 */
export function limitBrowserSessions<S extends SessionStoreLike>(store: S, quotas: TenantQuotas): S {
  const open = store.open.bind(store);
  const close = store.close.bind(store);
  const slots = new Map<string, () => void>();
  store.open = (async (opts: unknown, tenantId = "local", ...rest: unknown[]) => {
    const release = await quotas.acquireContext(tenantId);
    try {
      const id = await open(opts, tenantId, ...rest);
      slots.set(id, release);
      return id;
    } catch (error) {
      release();
      throw error;
    }
  }) as S["open"];
  store.close = (async (id: string, tenantId?: string) => {
    const closed = await close(id, tenantId);
    if (closed) { slots.get(id)?.(); slots.delete(id); }
    return closed;
  }) as S["close"];
  return store;
}
