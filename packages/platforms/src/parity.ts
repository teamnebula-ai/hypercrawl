import type { PlatformResult, PlatformRecord } from "./types.js";

/**
 * Parity harness — the STRANGLER GATE. The migration keeps a platform's bridge
 * (Apify / Bright Data) as fallback until its native engine matches, then cuts
 * the bridge. "Matches" needs a definition that is not a vibe, so this module
 * compares a native result against a bridge result for the same request and
 * emits a verdict on two axes:
 *
 *   recall         — of the records the BRIDGE returned, what fraction did native
 *                    also return (by id)? Low recall = native is missing data.
 *   fieldAgreement — on the records BOTH returned, what fraction of the compared
 *                    key fields agree? Low agreement = native maps data wrong.
 *
 * Pure and synchronous: the caller runs both engines (that's I/O and cost) and
 * hands the two results here. A platform passes its parity gate when a run over
 * representative URLs clears both thresholds; only then is its bridge removed.
 */

export interface ParityThresholds {
  /** Min fraction of bridge ids that native must also return. Default 0.8. */
  minRecall: number;
  /** Min fraction of compared (id, field) pairs that must agree. Default 0.9. */
  minFieldAgreement: number;
}

export const DEFAULT_PARITY_THRESHOLDS: ParityThresholds = {
  minRecall: 0.8,
  minFieldAgreement: 0.9,
};

export interface FieldMismatch {
  id: string;
  field: string;
  native: unknown;
  bridge: unknown;
}

export interface ParityReport {
  platform: string;
  nativeCount: number;
  bridgeCount: number;
  /** Ids present in both results. */
  overlap: number;
  /** overlap / bridgeCount — how much of the bridge's data native reproduces. */
  recall: number;
  /** overlap / nativeCount — how much of native's data the bridge corroborates. */
  precision: number;
  /** Fraction of compared (id, field) pairs that agreed. 1 when nothing to compare. */
  fieldAgreement: number;
  /** Up to `maxMismatches` disagreements, for triage. */
  mismatches: FieldMismatch[];
  thresholds: ParityThresholds;
  /** True when recall AND fieldAgreement clear their thresholds (bridge is removable). */
  verdict: "pass" | "fail";
  /** Human-readable reasons a failing verdict failed. */
  reasons: string[];
}

/** Index records by id (last write wins; ids are unique per result in practice). */
function byId(records: PlatformRecord[]): Map<string, PlatformRecord> {
  const m = new Map<string, PlatformRecord>();
  for (const r of records) if (typeof r.id === "string" && r.id.length > 0) m.set(r.id, r);
  return m;
}

/** Normalize a field value for comparison: primitives compared directly, objects by JSON. */
function normalize(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "object") {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

/**
 * Compare a native result against a bridge result. `keyFields` are the
 * record.fields keys that must agree for parity (e.g. TikTok ["desc"] +
 * engagement). A null result counts as zero records. Never throws.
 */
export function compareParity(
  platform: string,
  native: PlatformResult | null,
  bridge: PlatformResult | null,
  keyFields: string[],
  thresholds: Partial<ParityThresholds> = {},
  maxMismatches = 25,
): ParityReport {
  const th: ParityThresholds = { ...DEFAULT_PARITY_THRESHOLDS, ...thresholds };
  const nativeRecs = native?.records ?? [];
  const bridgeRecs = bridge?.records ?? [];
  const nById = byId(nativeRecs);
  const bById = byId(bridgeRecs);

  let overlap = 0;
  let fieldComparisons = 0;
  let fieldMatches = 0;
  const mismatches: FieldMismatch[] = [];

  for (const [id, bRec] of bById) {
    const nRec = nById.get(id);
    if (!nRec) continue;
    overlap++;
    for (const field of keyFields) {
      fieldComparisons++;
      const nv = normalize(nRec.fields?.[field]);
      const bv = normalize(bRec.fields?.[field]);
      if (nv === bv) {
        fieldMatches++;
      } else if (mismatches.length < maxMismatches) {
        mismatches.push({ id, field, native: nRec.fields?.[field], bridge: bRec.fields?.[field] });
      }
    }
  }

  const recall = bById.size === 0 ? 1 : overlap / bById.size;
  const precision = nById.size === 0 ? (bById.size === 0 ? 1 : 0) : overlap / nById.size;
  const fieldAgreement = fieldComparisons === 0 ? 1 : fieldMatches / fieldComparisons;

  const reasons: string[] = [];
  if (recall < th.minRecall) {
    reasons.push(
      `recall ${recall.toFixed(2)} < ${th.minRecall} (native missing ${bById.size - overlap} of ${bById.size} bridge records)`,
    );
  }
  if (fieldAgreement < th.minFieldAgreement) {
    reasons.push(
      `fieldAgreement ${fieldAgreement.toFixed(2)} < ${th.minFieldAgreement} (${fieldComparisons - fieldMatches} of ${fieldComparisons} field comparisons disagreed)`,
    );
  }

  return {
    platform,
    nativeCount: nById.size,
    bridgeCount: bById.size,
    overlap,
    recall,
    precision,
    fieldAgreement,
    mismatches,
    thresholds: th,
    verdict: reasons.length === 0 ? "pass" : "fail",
    reasons,
  };
}

/** Aggregate several per-URL reports into one gate verdict for a platform. */
export function aggregateParity(reports: ParityReport[]): {
  platform: string;
  runs: number;
  passed: number;
  verdict: "pass" | "fail";
} {
  const platform = reports[0]?.platform ?? "";
  const passed = reports.filter((r) => r.verdict === "pass").length;
  return {
    platform,
    runs: reports.length,
    passed,
    // The gate passes only when EVERY representative run passed.
    verdict: reports.length > 0 && passed === reports.length ? "pass" : "fail",
  };
}
