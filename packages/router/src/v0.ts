/**
 * Router v0: rules plus counts.
 *
 *  1. Never a candidate flagged needs_reauthoring (by the caller, or by the log
 *     until the candidate is re-authored: Candidate.authoredAt after the flagged run).
 *  2. Qualified = at least minRuns recent runs and >= minSuccessRate success.
 *     Pick the cheapest qualified one (observed mean $, then expected $), then
 *     the faster, then by id.
 *  3. Explore: a candidate with fewer than minRuns runs is unknown. When one
 *     qualifies, an unknown candidate that is expected to be CHEAPER than it is
 *     tried with probability exploreRate (a dearer unknown cannot beat it on the
 *     rule, so it is not worth the risk). When none qualifies, the unknown
 *     candidate with the fewest runs is tried (cheapest first on ties).
 *  4. Every candidate known and none qualifies: the best observed success rate
 *     (Laplace-smoothed), cheapest on ties.
 */
import type { Candidate, CandidateStats, Decision, Rng } from "./types.js";

export interface V0Options {
  /** Runs a candidate needs before its rate is trusted (default 10). */
  minRuns?: number;
  /** Success rate a candidate needs to qualify (default 0.95). */
  minSuccessRate?: number;
  /** Chance of trying a cheaper unknown candidate over a qualified one (default 0.05). */
  exploreRate?: number;
  rng?: Rng;
}

export const V0_DEFAULTS = { minRuns: 10, minSuccessRate: 0.95, exploreRate: 0.05 } as const;

const EMPTY: CandidateStats = { runs: 0, successes: 0, meanUsd: null, meanLatencyMs: null, needsReauthoring: false };

export interface Scored {
  c: Candidate;
  s: CandidateStats;
  /** Observed mean $, else the caller's expected $, else 0 (unknown cost is not penalised). */
  usd: number;
  ms: number;
}

/** Candidates that may be picked at all, with their stats and cost estimates. */
export function eligible(candidates: Candidate[], stats: Map<string, CandidateStats>): Scored[] {
  return candidates
    .map((c) => {
      const s = stats.get(c.id) ?? EMPTY;
      return { c, s, usd: s.meanUsd ?? c.expectedUsd ?? 0, ms: s.meanLatencyMs ?? c.expectedLatencyMs ?? 0 };
    })
    .filter((x) => !x.c.needsReauthoring && !flaggedByLog(x.c, x.s));
}

/**
 * The log's flag holds until the candidate is re-authored: a candidate whose current
 * version was authored after the flagged run (authoredAt) is eligible again, so it can
 * run and log a newer row. Without authoredAt the flag holds.
 */
function flaggedByLog(c: Candidate, s: CandidateStats): boolean {
  if (!s.needsReauthoring) return false;
  return !(c.authoredAt !== undefined && s.flaggedAt !== undefined && c.authoredAt > s.flaggedAt);
}

const byCost = (a: Scored, b: Scored) => a.usd - b.usd || a.ms - b.ms || (a.c.id < b.c.id ? -1 : a.c.id > b.c.id ? 1 : 0);

export function chooseV0(candidates: Candidate[], stats: Map<string, CandidateStats>, opts: V0Options = {}): Decision {
  const minRuns = opts.minRuns ?? V0_DEFAULTS.minRuns;
  const bar = opts.minSuccessRate ?? V0_DEFAULTS.minSuccessRate;
  const exploreRate = opts.exploreRate ?? V0_DEFAULTS.exploreRate;
  const rng = opts.rng ?? Math.random;
  const pool = eligible(candidates, stats);
  if (pool.length === 0) return { router: "v0", candidateId: null, reason: "none" };

  const qualified = pool.filter((x) => x.s.runs >= minRuns && x.s.successes / x.s.runs >= bar).sort(byCost);
  const unknown = pool.filter((x) => x.s.runs < minRuns).sort((a, b) => a.s.runs - b.s.runs || byCost(a, b));
  const best = qualified[0];
  if (best) {
    const cheaper = unknown.filter((x) => x.usd < best.usd);
    if (cheaper.length > 0 && rng() < exploreRate) return { router: "v0", candidateId: cheaper[0]!.c.id, reason: "explore" };
    return { router: "v0", candidateId: best.c.id, reason: "qualified" };
  }
  if (unknown.length > 0) return { router: "v0", candidateId: unknown[0]!.c.id, reason: "explore" };
  const rate = (x: Scored) => (x.s.successes + 1) / (x.s.runs + 2);
  const top = [...pool].sort((a, b) => rate(b) - rate(a) || byCost(a, b))[0]!;
  return { router: "v0", candidateId: top.c.id, reason: "best_effort" };
}
