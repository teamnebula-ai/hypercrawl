/**
 * The router's two entry points:
 *
 *  - chooseRoute(): among the candidates for (host, path template, intent),
 *    pick one with v0 (rules plus counts) or v1 (Thompson sampling), reading
 *    the tenant's recent log rows and, for candidates the log has not seen,
 *    capability_memory counts passed as priorStats.
 *  - recordOutcome(): price and append one request-log row.
 *
 * Settings: HYPERCRAWL_ROUTER=v0|v1 (default v0), HYPERCRAWL_ROUTER_MIN_RUNS
 * (default 10), HYPERCRAWL_ROUTER_LAMBDA (v1 cost weight, default 1) and
 * HYPERCRAWL_PROXY_USD_PER_GB (default 7).
 */
import { DEFAULT_PROXY_USD_PER_GB, priceRequest } from "./pricing.js";
import { summarize } from "./stats.js";
import type { RouteLogStore } from "./store.js";
import {
  AUTH_STATES, ROUTE_OUTCOMES,
  type Candidate, type CandidateStats, type Decision, type Rng, type RouteFeatures, type RouteOutcome, type RouteRecord,
  type RouterVersion,
} from "./types.js";
import { V0_DEFAULTS, chooseV0 } from "./v0.js";
import { V1_DEFAULTS, chooseV1 } from "./v1.js";

export interface RouterConfig {
  version: RouterVersion;
  minRuns: number;
  minSuccessRate: number;
  exploreRate: number;
  /** Recent rows per candidate the router reads (default 50). */
  window: number;
  lambda: number;
  costScaleUsd: number;
  latencyWeight: number;
  usdPerGb: number;
}

export const DEFAULT_ROUTER_CONFIG: RouterConfig = {
  version: "v0",
  minRuns: V0_DEFAULTS.minRuns,
  minSuccessRate: V0_DEFAULTS.minSuccessRate,
  exploreRate: V0_DEFAULTS.exploreRate,
  window: 50,
  lambda: V1_DEFAULTS.lambda,
  costScaleUsd: V1_DEFAULTS.costScaleUsd,
  latencyWeight: V1_DEFAULTS.latencyWeight,
  usdPerGb: DEFAULT_PROXY_USD_PER_GB,
};

function envNumber(env: Record<string, string | undefined>, name: string, fallback: number, opts: { int?: boolean; min: number }): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < opts.min || (opts.int && !Number.isInteger(n))) {
    throw new Error(`${name} must be ${opts.int ? "an integer" : "a number"} >= ${opts.min} (got "${raw}")`);
  }
  return n;
}

type Env = Record<string, string | undefined>;

/** HYPERCRAWL_PROXY_USD_PER_GB (default 7), read on its own so other router settings cannot affect it. */
export function proxyUsdPerGbFromEnv(env: Env = process.env): number {
  return envNumber(env, "HYPERCRAWL_PROXY_USD_PER_GB", DEFAULT_PROXY_USD_PER_GB, { min: 0 });
}

export function routerConfigFromEnv(env: Env = process.env): RouterConfig {
  const raw = env.HYPERCRAWL_ROUTER?.trim().toLowerCase() || "v0";
  if (raw !== "v0" && raw !== "v1") throw new Error(`HYPERCRAWL_ROUTER must be v0 or v1 (got "${raw}")`);
  const minRuns = envNumber(env, "HYPERCRAWL_ROUTER_MIN_RUNS", DEFAULT_ROUTER_CONFIG.minRuns, { int: true, min: 1 });
  return {
    ...DEFAULT_ROUTER_CONFIG,
    version: raw,
    minRuns,
    window: Math.max(DEFAULT_ROUTER_CONFIG.window, minRuns),
    lambda: envNumber(env, "HYPERCRAWL_ROUTER_LAMBDA", DEFAULT_ROUTER_CONFIG.lambda, { min: 0 }),
    usdPerGb: proxyUsdPerGbFromEnv(env),
  };
}

export interface ChooseRouteInput {
  store: RouteLogStore;
  tenantId: string;
  features: Pick<RouteFeatures, "host" | "pathTemplate" | "intent">;
  candidates: Candidate[];
  /** Overrides the environment settings (routerConfigFromEnv), field by field. */
  config?: Partial<RouterConfig>;
  /** Settings source (default process.env): HYPERCRAWL_ROUTER, _ROUTER_MIN_RUNS, _ROUTER_LAMBDA. */
  env?: Env;
  rng?: Rng;
  /** Counts from elsewhere (capability_memory) for candidates the log has no rows for. */
  priorStats?: Map<string, CandidateStats>;
}

export interface RouteChoice extends Decision {
  /** The stats the decision used, per candidate. */
  stats: Map<string, CandidateStats>;
}

export async function chooseRoute(input: ChooseRouteInput): Promise<RouteChoice> {
  // Precedence: defaults < environment < explicit config. A bad setting throws.
  const cfg = { ...routerConfigFromEnv(input.env ?? process.env), ...input.config };
  const window = Math.max(cfg.window, cfg.minRuns);
  const { host, pathTemplate, intent } = input.features;
  const rows = await input.store.recent(input.tenantId, { host, pathTemplate, intent }, window);
  const stats = summarize(rows, window);
  for (const [id, s] of input.priorStats ?? []) if (!stats.has(id)) stats.set(id, s);
  const decision = cfg.version === "v1"
    ? chooseV1(input.candidates, stats, {
      lambda: cfg.lambda, costScaleUsd: cfg.costScaleUsd, latencyWeight: cfg.latencyWeight, rng: input.rng,
    })
    : chooseV0(input.candidates, stats, {
      minRuns: cfg.minRuns, minSuccessRate: cfg.minSuccessRate, exploreRate: cfg.exploreRate, rng: input.rng,
    });
  return { ...decision, stats };
}

export interface OutcomeInput {
  features: RouteFeatures;
  candidateId: string;
  outcome: RouteOutcome;
  failureKind?: string | null;
  latencyMs: number;
  proxyBytes?: number;
  modelUsd?: number;
  /** Epoch ms; defaults to now. */
  at?: number;
}

/** Validate, price (proxy bytes at usdPerGb plus model $) and append one log row. Returns the row. */
export async function recordOutcome(
  store: RouteLogStore,
  tenantId: string,
  input: OutcomeInput,
  /** usdPerGb wins; else HYPERCRAWL_PROXY_USD_PER_GB from env (default process.env); else 7. */
  opts: { usdPerGb?: number; env?: Env } = {},
): Promise<RouteRecord> {
  if (!tenantId) throw new Error("recordOutcome: tenantId is required");
  if (!input.candidateId) throw new Error("recordOutcome: candidateId is required");
  if (!(ROUTE_OUTCOMES as readonly string[]).includes(input.outcome)) {
    throw new Error(`recordOutcome: outcome must be one of ${ROUTE_OUTCOMES.join(", ")}`);
  }
  const f = input.features;
  if (!f.host || !f.pathTemplate || !f.intent) throw new Error("recordOutcome: host, pathTemplate and intent are required");
  if (!(AUTH_STATES as readonly string[]).includes(f.authState)) throw new Error(`recordOutcome: authState must be one of ${AUTH_STATES.join(", ")}`);
  if (!Number.isInteger(f.hour) || f.hour < 0 || f.hour > 23) throw new Error("recordOutcome: hour must be 0-23");
  if (!Number.isFinite(input.latencyMs) || input.latencyMs < 0) throw new Error("recordOutcome: latencyMs must be >= 0");
  const price = priceRequest({ proxyBytes: input.proxyBytes, modelUsd: input.modelUsd }, opts.usdPerGb ?? proxyUsdPerGbFromEnv(opts.env ?? process.env));
  const record: RouteRecord = {
    features: { ...f, pageClass: f.pageClass ?? null },
    candidateId: input.candidateId,
    outcome: input.outcome,
    failureKind: input.outcome === "success" ? null : (input.failureKind ?? null),
    latencyMs: Math.round(input.latencyMs),
    proxyBytes: input.proxyBytes ?? 0,
    ...price,
    at: input.at ?? Date.now(),
  };
  await store.append(tenantId, record);
  return record;
}
