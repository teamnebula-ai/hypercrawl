/**
 * E1 scorer: run any page-state classifier over labelled captures and report per-class precision
 * and recall with cluster-bootstrap CIs (clusters are hosts), plus a confusion matrix. Pure.
 */
import { mulberry32, percentile } from "../stats.js";
import { PAGE_STATES, type Capture, type PageState } from "./labels.js";

/** A classifier is a function from a captured response (status, headers, HTML) to a state. */
export type PageStateClassifier = (c: Capture) => PageState;

export interface LabelledCapture {
  capture: Capture;
  label: PageState;
  /** Resampling cluster, normally the host. */
  cluster: string;
}

export interface Ratio { value: number | null; lo: number | null; hi: number | null; n: number }

export interface ClassMetrics {
  /** Gold captures of the class. */
  support: number;
  /** Captures the classifier put in the class. */
  predicted: number;
  tp: number;
  precision: Ratio;
  recall: Ratio;
}

export interface PageStateScore {
  n: number;
  accuracy: Ratio;
  perClass: Record<PageState, ClassMetrics>;
  /** blocked and app_shell taken together as "not content the crawler should serve" (the F1 bar). */
  blockedOrAppShell: ClassMetrics;
  /** confusion[gold][predicted] */
  confusion: Record<PageState, Record<PageState, number>>;
  resamples: number;
  seed: number;
}

export interface BootOptions { resamples?: number; seed?: number }

const r4 = (x: number): number => Math.round(x * 1e4) / 1e4;

/** Cluster bootstrap of sum(num) / sum(den): resample clusters with replacement, 2.5 / 97.5 percentiles. */
export function clusterBootstrapRatio(units: ReadonlyArray<{ cluster: string; num: number; den: number }>, opts: BootOptions = {}): Ratio {
  const resamples = opts.resamples ?? 2000;
  const groups = new Map<string, { num: number; den: number }>();
  for (const u of units) {
    const g = groups.get(u.cluster) ?? { num: 0, den: 0 };
    g.num += u.num;
    g.den += u.den;
    groups.set(u.cluster, g);
  }
  const gs = [...groups.values()].filter((g) => g.den > 0);
  const num = gs.reduce((s, g) => s + g.num, 0);
  const den = gs.reduce((s, g) => s + g.den, 0);
  if (den === 0) return { value: null, lo: null, hi: null, n: 0 };
  const rng = mulberry32(opts.seed ?? 20261214);
  const draws: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let a = 0;
    let b = 0;
    for (let i = 0; i < gs.length; i++) {
      const g = gs[Math.floor(rng() * gs.length)]!;
      a += g.num;
      b += g.den;
    }
    draws.push(a / b);
  }
  return { value: r4(num / den), lo: r4(percentile(draws, 2.5)), hi: r4(percentile(draws, 97.5)), n: den };
}

function metrics(rows: ReadonlyArray<{ cluster: string; gold: boolean; pred: boolean }>, opts: BootOptions): ClassMetrics {
  const support = rows.filter((r) => r.gold).length;
  const predicted = rows.filter((r) => r.pred).length;
  const tp = rows.filter((r) => r.gold && r.pred).length;
  return {
    support, predicted, tp,
    precision: clusterBootstrapRatio(rows.filter((r) => r.pred).map((r) => ({ cluster: r.cluster, num: r.gold ? 1 : 0, den: 1 })), opts),
    recall: clusterBootstrapRatio(rows.filter((r) => r.gold).map((r) => ({ cluster: r.cluster, num: r.pred ? 1 : 0, den: 1 })), opts),
  };
}

export function scorePageState(items: readonly LabelledCapture[], classify: PageStateClassifier, opts: BootOptions = {}): PageStateScore {
  const resamples = opts.resamples ?? 2000;
  const seed = opts.seed ?? 20261214;
  const o = { resamples, seed };
  const rows = items.map((it) => ({ cluster: it.cluster, gold: it.label, pred: classify(it.capture) }));
  const confusion = Object.fromEntries(PAGE_STATES.map((g) => [g, Object.fromEntries(PAGE_STATES.map((p) => [p, 0]))])) as PageStateScore["confusion"];
  for (const r of rows) confusion[r.gold][r.pred]++;
  const perClass = Object.fromEntries(PAGE_STATES.map((k) => [k, metrics(rows.map((r) => ({ cluster: r.cluster, gold: r.gold === k, pred: r.pred === k })), o)])) as PageStateScore["perClass"];
  const notContent = (s: PageState) => s === "blocked" || s === "app_shell";
  return {
    n: rows.length,
    accuracy: clusterBootstrapRatio(rows.map((r) => ({ cluster: r.cluster, num: r.gold === r.pred ? 1 : 0, den: 1 })), o),
    perClass,
    blockedOrAppShell: metrics(rows.map((r) => ({ cluster: r.cluster, gold: notContent(r.gold), pred: notContent(r.pred) })), o),
    confusion,
    resamples,
    seed,
  };
}
