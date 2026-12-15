/**
 * The request log hook for verb calls (hypercrawl_read and hypercrawl_data in
 * @hypercrawl/mcp-server). It times the routed call, classifies the result and
 * appends one row through recordOutcome. Logging never changes or fails the
 * call: the write is fire-and-forget, and a store error is reported once to
 * stderr and otherwise ignored. flushRouteLog() awaits pending writes (tests).
 *
 * HYPERCRAWL_ROUTER_LOG: auto (default; Postgres when a database is configured,
 * APP_DATABASE_URL or DATABASE_URL as for the app client, else process memory),
 * memory, postgres or off.
 *
 * Retention: after a write, the tenant's rows older than
 * HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS (default 30; 0 keeps them forever) are
 * deleted, at most once an hour per tenant per process. Writes are
 * fire-and-forget: a process that exits with process.exit() right after a call
 * can lose that call's row unless it awaits flushRouteLog() first.
 */
import { appDatabaseUrl } from "@hypercrawl/db";
import { PostgresRouteLogStore } from "./pg-store.js";
import { proxyUsdPerGbFromEnv, recordOutcome } from "./router.js";
import { MemoryRouteLogStore, type RouteLogStore } from "./store.js";
import type { AuthState, RouteOutcome } from "./types.js";

export function routeLogFromEnv(env: Record<string, string | undefined> = process.env): RouteLogStore | null {
  const mode = env.HYPERCRAWL_ROUTER_LOG?.trim().toLowerCase() || "auto";
  switch (mode) {
    case "off": return null;
    case "memory": return new MemoryRouteLogStore({ maxRecords: 50_000 });
    case "postgres": return new PostgresRouteLogStore();
    case "auto": return appDatabaseUrl(env) ? new PostgresRouteLogStore() : new MemoryRouteLogStore({ maxRecords: 50_000 });
    default: throw new Error(`HYPERCRAWL_ROUTER_LOG must be auto, memory, postgres or off (got "${mode}")`);
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
export const DEFAULT_ROUTE_LOG_RETENTION_DAYS = 30;

/** HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS: days of request-log rows to keep (default 30; 0 = forever). */
export function routeLogRetentionDaysFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env.HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS?.trim();
  if (!raw) return DEFAULT_ROUTE_LOG_RETENTION_DAYS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS must be a number >= 0 (got "${raw}")`);
  return n;
}

let active: RouteLogStore | null | undefined;
/** Last prune time per tenant (epoch ms of the call that triggered it). */
const lastPrune = new Map<string, number>();
const pending = new Set<Promise<unknown>>();
let warned = false;

/** The process request log (built from the environment on first use). */
export function getRouteLog(): RouteLogStore | null {
  if (active === undefined) {
    try {
      active = routeLogFromEnv();
    } catch (error) {
      warnOnce(error);
      active = null;
    }
  }
  return active;
}

/** Replace the process request log; null turns logging off, undefined rebuilds it from the environment. */
export function setRouteLog(store: RouteLogStore | null | undefined): void {
  active = store;
  lastPrune.clear();
}

/** Delete the tenant's expired rows when due (once an hour per tenant). Never throws. */
function maybePrune(store: RouteLogStore, tenantId: string, nowMs: number): void {
  if (!store.prune) return;
  let days: number;
  try {
    days = routeLogRetentionDaysFromEnv();
  } catch (error) {
    warnOnce(error);
    return;
  }
  if (days <= 0) return;
  const last = lastPrune.get(tenantId);
  if (last !== undefined && nowMs - last < PRUNE_EVERY_MS) return;
  lastPrune.set(tenantId, nowMs);
  const p = store.prune(tenantId, nowMs - days * DAY_MS).catch(warnOnce).finally(() => pending.delete(p));
  pending.add(p);
}

/** Wait for every pending log write. */
export async function flushRouteLog(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending]);
}

function warnOnce(error: unknown) {
  if (warned) return;
  warned = true;
  console.error(`[hypercrawl:router] request log disabled for a write: ${error instanceof Error ? error.message : String(error)}`);
}

export interface VerbCall {
  intent: string;
  /** The routed candidate, e.g. read:page, read:public, data:get. */
  candidateId: string;
  url: unknown;
  tenantId: string;
  /** Host and path template of a URL (core capabilityKeyOf), or null. */
  keyOf: (url: string) => { host: string; pathTemplate: string } | null;
  authState?: AuthState;
  now?: () => number;
}

interface ToolResult { isError?: boolean; content?: Array<{ type?: string; text?: string }> }

/** A failure kind from an error result's text. */
export function failureKindOf(text: string): string {
  const t = text.toLowerCase();
  if (/captcha|challenge|blocked|forbidden|\b403\b|access denied|\bbot\b/.test(t)) return "blocked";
  if (/timed? ?out|timeout/.test(t)) return "timeout";
  if (/unreachable|enotfound|econnrefused|\b5\d\d\b/.test(t)) return "unreachable";
  if (/egress|private address|not allowed/.test(t)) return "egress";
  return "error";
}

/** Model spend a tool reported, when its first text block is JSON with a numeric costUsd. */
function modelUsdOf(result: ToolResult): number {
  const text = result.content?.[0]?.text;
  if (!text || text[0] !== "{") return 0;
  try {
    const v = (JSON.parse(text) as { costUsd?: unknown }).costUsd;
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
  } catch {
    return 0;
  }
}

/** Run a verb call and log one router request row for it. Returns (or throws) exactly what `run` does. */
export async function logVerbCall<T>(call: VerbCall, run: () => Promise<T>): Promise<T> {
  const store = getRouteLog();
  const key = store && typeof call.url === "string" ? safeKey(call) : null;
  if (!store || !key) return run();
  const now = call.now ?? Date.now;
  const started = now();
  const write = (outcome: RouteOutcome, failureKind: string | null, modelUsd: number) => {
    const ended = now();
    const p = recordOutcome(store, call.tenantId, {
      features: { ...key, intent: call.intent, authState: call.authState ?? "unknown", pageClass: null, hour: new Date(started).getUTCHours() },
      candidateId: call.candidateId, outcome, failureKind, latencyMs: Math.max(0, ended - started), modelUsd, at: started,
    }, { usdPerGb: usdPerGb() }).then(() => maybePrune(store, call.tenantId, ended)).catch(warnOnce).finally(() => pending.delete(p));
    pending.add(p);
  };
  let result: T;
  try {
    result = await run();
  } catch (error) {
    write("fail", "exception", 0);
    throw error;
  }
  const r = (result ?? {}) as ToolResult;
  if (r.isError) write("fail", failureKindOf(r.content?.map((c) => c.text ?? "").join(" ") ?? ""), modelUsdOf(r));
  else write("success", null, modelUsdOf(r));
  return result;
}

function safeKey(call: VerbCall) {
  try {
    const k = call.keyOf(call.url as string);
    return k ? { host: k.host, pathTemplate: k.pathTemplate } : null;
  } catch {
    return null;
  }
}

let cachedUsdPerGb: number | undefined;
function usdPerGb(): number {
  if (cachedUsdPerGb === undefined) {
    try {
      cachedUsdPerGb = proxyUsdPerGbFromEnv();
    } catch (error) {
      warnOnce(error);
      cachedUsdPerGb = 7;
    }
  }
  return cachedUsdPerGb;
}
