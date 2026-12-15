/**
 * Scoring and statistics for the agent-browser comparison. Needle-returned is the
 * score.ts rule (normalised gold needle is a substring of what the system returned),
 * applied to every output form; read-keys is score.ts's read rule (every key sentence,
 * fuzzy). Medians get a seeded bootstrap 95% CI; paired differences are b - a.
 */
import { bootstrapMedianCI, median } from "../render-latency.js";
import { fuzzyContains, normalise } from "../score.js";
import { clusterBootstrapDiff, mulberry32, percentile } from "../stats.js";
import type { ExpGold, TaskKind } from "../types.js";

const SCORED = new Set(["agreed", "adjudicated"]);
const eligible = (g: ExpGold, k: TaskKind) => SCORED.has(String(g.status[k] ?? "")) && g[k] !== undefined;

/** null when gold has no scorable success needle; false when the output is missing. */
export function needleReturned(gold: ExpGold, output: string | null): boolean | null {
  if (!eligible(gold, "data") || !gold.data!.expectSuccess) return null;
  if (output === null) return false;
  return normalise(output).includes(normalise(gold.data!.needle));
}

/** null when gold has no scorable read task. */
export function readKeysHit(gold: ExpGold, output: string | null): boolean | null {
  if (!eligible(gold, "read")) return null;
  if (output === null || output.trim() === "") return false;
  return gold.read!.key.every((k) => fuzzyContains(output, k));
}

export interface Summary {
  n: number;
  median: number;
  lo: number;
  hi: number;
}

export function summarize(xs: readonly number[]): Summary {
  const [lo, hi] = bootstrapMedianCI(xs);
  return { n: xs.length, median: median(xs), lo, hi };
}

/** Median of per-pair (b - a), bootstrap CI over pairs. Pairs with a missing side are dropped. */
export function pairedMedianDiff(pairs: ReadonlyArray<{ key: string; a: number | null; b: number | null }>, resamples = 4000, seed = 20261213): Summary {
  const d = pairs.filter((p) => p.a !== null && p.b !== null).map((p) => p.b! - p.a!);
  if (!d.length) return { n: 0, median: Number.NaN, lo: Number.NaN, hi: Number.NaN };
  const rng = mulberry32(seed);
  const meds: number[] = [];
  for (let r = 0; r < resamples; r++) {
    const s: number[] = [];
    for (let i = 0; i < d.length; i++) s.push(d[Math.floor(rng() * d.length)]!);
    meds.push(median(s));
  }
  return { n: d.length, median: median(d), lo: percentile(meds, 2.5), hi: percentile(meds, 97.5) };
}

export interface Proportion {
  n: number;
  k: number;
  p: number;
  lo: number;
  hi: number;
}

/** Share of true among non-null values, with a percentile bootstrap CI. */
export function proportion(xs: ReadonlyArray<boolean | null>, resamples = 4000, seed = 20261213): Proportion {
  const v = xs.filter((x): x is boolean => x !== null).map((x) => (x ? 1 : 0));
  const k = v.reduce<number>((s, x) => s + x, 0);
  if (!v.length) return { n: 0, k: 0, p: Number.NaN, lo: Number.NaN, hi: Number.NaN };
  const rng = mulberry32(seed);
  const means: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let s = 0;
    for (let i = 0; i < v.length; i++) s += v[Math.floor(rng() * v.length)]!;
    means.push(s / v.length);
  }
  return { n: v.length, k, p: k / v.length, lo: percentile(means, 2.5), hi: percentile(means, 97.5) };
}

/** mean(b) - mean(a) over complete pairs, bootstrap resampling clusters (hosts). */
export function pairedProportionDiff(pairs: ReadonlyArray<{ cluster: string; a: boolean | null; b: boolean | null }>) {
  const units = pairs.filter((p) => p.a !== null && p.b !== null).map((p) => ({ cluster: p.cluster, a: p.a ? 1 : 0, b: p.b ? 1 : 0 }));
  return clusterBootstrapDiff(units, { resamples: 4000 });
}
