/**
 * @hypercrawl/core — observability.ts
 *
 * Turns an `AcquireOutcome` (the per-URL result of the capability ladder) into a
 * flat, structured `AcquireRecord`, and rolls a batch of records up into an
 * `AcquireRollup`. This is the metrics surface of the ladder: `acquire()` itself
 * only decides WHICH rung wins and fails loudly — it does not emit metrics. This
 * module is the pure, dependency-free transform from "one outcome" to "a row you
 * can log/aggregate" so the delivery layer (MCP tools, crawl loops) can measure
 * the ladder without re-deriving the same fields in a dozen call sites.
 *
 * The two metrics that matter for a cost-ordered ladder are NOT raw request
 * counts: they are COST-PER-SUCCESSFUL-EXTRACTION and SUCCESS RATE. A ladder that
 * "succeeds" by climbing to vision on every URL is a failure even at 100% success
 * rate — the cost axes (USD and the scarce Hermes slot-seconds, finding F2) are
 * what expose it. So the rollup keeps both cost axes as first-class totals
 * alongside success rate, and breaks the batch down by tier and by via so a
 * regression ("everything now climbs to the agent") is visible in the shape of
 * the distribution, not just the headline number.
 *
 * Kept pure (no I/O, no clock, no logger): the same records aggregate identically
 * in a test, a CLI summary, or a server-side metrics sink, and the module is fully
 * unit-testable with plain objects.
 */
import type { AcquireOutcome } from "./acquire.js";

/**
 * One flattened row per `acquire()` call — the log/metric shape. Deliberately
 * denormalized from `AcquireOutcome`: `url`/`domain` for attribution, the winning
 * `tier`/`via`, both cost axes, a boolean `success`, and (only when blocked) the
 * `blockReason`. The per-rung `attempts` ledger is intentionally dropped here —
 * this is the summary row, not the trace.
 */
export interface AcquireRecord {
  /** The acquired URL (verbatim, as passed to acquire()). */
  url: string;
  /** Host of `url` with a leading "www." stripped; "" when url is unparseable. */
  domain: string;
  /** The winning rung's tier, or the highest rung tried on a block. */
  tier: number;
  /** Which method produced the result ("none" when blocked). */
  via: string;
  /** Total USD cost across every attempted rung. */
  costUsd: number;
  /** Total Hermes/agent slot-seconds across every attempted rung (finding F2). */
  slotSeconds: number;
  /** True when the intent was satisfied (i.e. the outcome was not blocked). */
  success: boolean;
  /** The loud-failure reason — present only on a blocked (unsuccessful) outcome. */
  blockReason?: string;
}

/**
 * Flatten a single ladder outcome into a metric row.
 *
 * `domain` is the URL host with a leading "www." stripped so "www.example.com"
 * and "example.com" aggregate as one site; an unparseable URL falls back to ""
 * rather than throwing (a bad URL should not sink the whole batch's rollup).
 * `success` is the inverse of `blocked`, and `blockReason` is carried only when
 * the outcome is blocked (a successful outcome has no reason).
 */
export function toAcquireRecord(url: string, outcome: AcquireOutcome): AcquireRecord {
  return {
    url,
    domain: hostOf(url),
    tier: outcome.tier,
    via: outcome.via,
    costUsd: outcome.costUsd,
    slotSeconds: outcome.slotSeconds,
    success: !outcome.blocked,
    blockReason: outcome.blocked ? outcome.reason : undefined,
  };
}

/**
 * Batch-level aggregate over a set of `AcquireRecord`s. `successRate` and the two
 * cost totals are the headline ladder-health numbers; `byTier`/`byVia` expose the
 * distribution (a healthy ladder concentrates in the cheap low tiers), and
 * `blockReasons` tallies WHY the failures failed so the dominant blocker is
 * obvious.
 */
export interface AcquireRollup {
  /** Number of records in the batch. */
  total: number;
  /** How many were successful. */
  succeeded: number;
  /** succeeded / total, or 0 when total is 0. */
  successRate: number;
  /** Sum of USD cost across the batch. */
  totalCostUsd: number;
  /** Sum of Hermes/agent slot-seconds across the batch (finding F2). */
  totalSlotSeconds: number;
  /** Count of records per winning tier. */
  byTier: Record<number, number>;
  /** Count of records per winning via. */
  byVia: Record<string, number>;
  /** Count of block reasons among the blocked (unsuccessful) records. */
  blockReasons: Record<string, number>;
}

/**
 * Aggregate a batch of records into a single rollup. Empty batch → all zeros,
 * empty maps, and a 0 success rate (division-by-zero guarded). Block reasons are
 * counted only over the blocked records, and a blocked record with no reason is
 * skipped (nothing to tally) rather than counted under an empty-string key.
 */
export function rollup(records: AcquireRecord[]): AcquireRollup {
  const byTier: Record<number, number> = {};
  const byVia: Record<string, number> = {};
  const blockReasons: Record<string, number> = {};
  let succeeded = 0;
  let totalCostUsd = 0;
  let totalSlotSeconds = 0;

  for (const rec of records) {
    if (rec.success) succeeded++;
    totalCostUsd += rec.costUsd;
    totalSlotSeconds += rec.slotSeconds;
    byTier[rec.tier] = (byTier[rec.tier] ?? 0) + 1;
    byVia[rec.via] = (byVia[rec.via] ?? 0) + 1;
    if (!rec.success && rec.blockReason !== undefined) {
      blockReasons[rec.blockReason] = (blockReasons[rec.blockReason] ?? 0) + 1;
    }
  }

  const total = records.length;
  return {
    total,
    succeeded,
    successRate: total === 0 ? 0 : succeeded / total,
    totalCostUsd,
    totalSlotSeconds,
    byTier,
    byVia,
    blockReasons,
  };
}

/**
 * Host of a URL with a leading "www." stripped, or "" when the URL cannot be
 * parsed. Kept private: callers want a `domain` field, not a URL parser.
 */
function hostOf(url: string): string {
  try {
    const host = new URL(url).host;
    // Only strip a leading "www." when at least one more label follows, so a site
    // legitimately hosted at www.com (where "www" IS the second-level domain) is
    // not mangled down to the bare TLD "com".
    return /^www\.[^.]+\./.test(host) ? host.replace(/^www\./, "") : host;
  } catch {
    return "";
  }
}
