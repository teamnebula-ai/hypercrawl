/**
 * Shared types of the request log and the router (Phase 7 P7.5).
 *
 * One routed request = one RouteRecord: the features the router saw, the
 * candidate (script or route id) it chose, what happened, how long it took and
 * what it cost. Every row trains the router; v0 and v1 read the same log.
 */

export const ROUTE_OUTCOMES = ["success", "fail", "needs_reauthoring"] as const;
/** success; fail (blocked, timeout, wrong data...); needs_reauthoring (the script no longer matches the page). */
export type RouteOutcome = (typeof ROUTE_OUTCOMES)[number];

export const AUTH_STATES = ["anonymous", "session", "account", "unknown"] as const;
export type AuthState = (typeof AUTH_STATES)[number];

/** What the router decides FOR: candidates and counts are kept per key. */
export interface RouteKey {
  host: string;
  /** Path template, e.g. `/p/:id` (core pathTemplateOf). */
  pathTemplate: string;
  /** read, data, act, ... */
  intent: string;
}

/** Everything logged about the request, beyond the key. */
export interface RouteFeatures extends RouteKey {
  authState: AuthState;
  /** Page class when known (product, list, profile...). */
  pageClass?: string | null;
  /** UTC hour 0-23 the request started. */
  hour: number;
}

export interface RouteRecord {
  features: RouteFeatures;
  /** Script or route id the request ran. A re-authored script gets a new id (version). */
  candidateId: string;
  outcome: RouteOutcome;
  /** Why it failed (blocked, timeout, empty, error...); null on success. */
  failureKind: string | null;
  latencyMs: number;
  proxyBytes: number;
  proxyUsd: number;
  modelUsd: number;
  /** proxyUsd + modelUsd. */
  usd: number;
  /** Epoch ms. */
  at: number;
}

/** A script or route the caller can run for a key. */
export interface Candidate {
  id: string;
  /** Prior cost estimate, used until the log has observed cost. */
  expectedUsd?: number;
  expectedLatencyMs?: number;
  /** Caller knows it is broken (e.g. the script library flagged it). Never picked. */
  needsReauthoring?: boolean;
  /**
   * Epoch ms the candidate's current version was authored. A needs_reauthoring flag the
   * log recorded before it belongs to an older version and no longer excludes the candidate.
   */
  authoredAt?: number;
}

/** Counts for one candidate over its recent window. */
export interface CandidateStats {
  runs: number;
  successes: number;
  /** Mean $ per run, or null when nothing was observed. */
  meanUsd: number | null;
  meanLatencyMs: number | null;
  /** The newest outcome was needs_reauthoring. */
  needsReauthoring: boolean;
  /** With needsReauthoring from the log: when that newest row was recorded (epoch ms). */
  flaggedAt?: number;
}

export type RouterVersion = "v0" | "v1";

export type DecisionReason =
  /** v0: cheapest candidate over the success bar. */
  | "qualified"
  /** v0: trying an unknown candidate. */
  | "explore"
  /** v0: every candidate known and none over the bar: best observed rate. */
  | "best_effort"
  /** v1: highest Thompson sample. */
  | "sample"
  /** Nothing eligible (all flagged needs_reauthoring, or no candidates). */
  | "none";

export interface Decision {
  router: RouterVersion;
  candidateId: string | null;
  reason: DecisionReason;
}

/** A source of uniform numbers in [0, 1). Seed it (mulberry32) for tests. */
export type Rng = () => number;
