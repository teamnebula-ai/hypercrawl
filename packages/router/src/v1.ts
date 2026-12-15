/**
 * Router v1: Thompson sampling over a Beta posterior of each candidate's
 * success rate, with a cost-aware reward:
 *
 *   score = sample(Beta(priorAlpha + successes, priorBeta + failures))
 *           - lambda * usd / costScaleUsd
 *           - latencyWeight * latencyMs / latencyScaleMs
 *
 * `usd` is the candidate's observed mean $ (else its expected $, else 0), so
 * the expected reward of a candidate is p - lambda * normalized cost. With the
 * defaults (lambda 1, costScaleUsd $0.10) a success is worth $0.10: a route
 * that costs $0.03 more must be 30 points more reliable to win. Latency is off
 * by default. Flagged needs_reauthoring candidates are never scored. Pass a
 * seeded rng (mulberry32) for reproducible decisions.
 */
import { sampleBeta } from "./rng.js";
import type { Candidate, CandidateStats, Decision, Rng } from "./types.js";
import { eligible } from "./v0.js";

export interface V1Options {
  lambda?: number;
  costScaleUsd?: number;
  latencyWeight?: number;
  latencyScaleMs?: number;
  priorAlpha?: number;
  priorBeta?: number;
  rng?: Rng;
}

export const V1_DEFAULTS = {
  lambda: 1, costScaleUsd: 0.1, latencyWeight: 0, latencyScaleMs: 10_000, priorAlpha: 1, priorBeta: 1,
} as const;

/** The reward v1 maximises in expectation, for a known success rate and cost. */
export function expectedReward(p: number, usd: number, latencyMs: number, opts: V1Options = {}): number {
  const o = { ...V1_DEFAULTS, ...stripUndefined(opts) };
  return p - (o.lambda * usd) / o.costScaleUsd - (o.latencyWeight * latencyMs) / o.latencyScaleMs;
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export function chooseV1(candidates: Candidate[], stats: Map<string, CandidateStats>, opts: V1Options = {}): Decision {
  const o = { ...V1_DEFAULTS, ...stripUndefined(opts) };
  const rng = opts.rng ?? Math.random;
  let bestId: string | null = null, bestScore = -Infinity;
  for (const x of eligible(candidates, stats)) {
    const p = sampleBeta(o.priorAlpha + x.s.successes, o.priorBeta + (x.s.runs - x.s.successes), rng);
    const score = expectedReward(p, x.usd, x.ms, o);
    if (score > bestScore) {
      bestScore = score;
      bestId = x.c.id;
    }
  }
  return bestId === null
    ? { router: "v1", candidateId: null, reason: "none" }
    : { router: "v1", candidateId: bestId, reason: "sample" };
}
