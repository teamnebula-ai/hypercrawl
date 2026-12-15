/** Per-candidate counts from the log, or from capability_memory tier rows. */
import type { CandidateStats, RouteRecord } from "./types.js";

/**
 * Stats per candidate over its newest `window` rows. `rows` must be newest
 * first (store.recent order). A candidate needs re-authoring while its newest
 * outcome is needs_reauthoring (flaggedAt: when); such a run also counts as a failure.
 */
export function summarize(rows: RouteRecord[], window: number): Map<string, CandidateStats> {
  const acc = new Map<string, { runs: number; successes: number; usd: number; ms: number; flagged: boolean; at: number }>();
  for (const r of rows) {
    let a = acc.get(r.candidateId);
    if (!a) {
      a = { runs: 0, successes: 0, usd: 0, ms: 0, flagged: r.outcome === "needs_reauthoring", at: r.at };
      acc.set(r.candidateId, a);
    }
    if (a.runs >= window) continue;
    a.runs++;
    if (r.outcome === "success") a.successes++;
    a.usd += r.usd;
    a.ms += r.latencyMs;
  }
  const out = new Map<string, CandidateStats>();
  for (const [id, a] of acc) {
    out.set(id, {
      runs: a.runs,
      successes: a.successes,
      meanUsd: a.runs ? a.usd / a.runs : null,
      meanLatencyMs: a.runs ? a.ms / a.runs : null,
      needsReauthoring: a.flagged,
      ...(a.flagged ? { flaggedAt: a.at } : {}),
    });
  }
  return out;
}

/** The fields of a capability_memory row (@hypercrawl/registry TierStats) the router reads. */
export interface CapabilityTierLike {
  tier: number;
  successCount: number;
  attemptCount: number;
  totalCostUsd: number;
}

/**
 * capability_memory rows as candidate stats, one candidate per ladder rung
 * (`tier:N` by default). These are cumulative counts, not a recent window; the
 * log takes precedence for any candidate it has rows for (chooseRoute).
 */
export function statsFromCapabilityMemory(
  tiers: CapabilityTierLike[],
  idOf: (tier: number) => string = (t) => `tier:${t}`,
): Map<string, CandidateStats> {
  return new Map(tiers.map((t) => [idOf(t.tier), {
    runs: t.attemptCount,
    successes: t.successCount,
    meanUsd: t.attemptCount > 0 ? t.totalCostUsd / t.attemptCount : null,
    meanLatencyMs: null,
    needsReauthoring: false,
  }]));
}
