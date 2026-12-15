/** Phase 5 experiment statistics. Pure functions; no I/O. See PRD §9. */

/** Seeded PRNG (mulberry32) returning floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Solved in strictly more than half of the rounds present. Ties are not solved. */
export function majoritySolved(rounds: readonly boolean[]): boolean {
  const n = rounds.length;
  if (n === 0) return false;
  return rounds.filter(Boolean).length * 2 > n;
}

/** Solved in some but not all rounds. */
export function isFlaky(rounds: readonly boolean[]): boolean {
  const k = rounds.filter(Boolean).length;
  return k > 0 && k < rounds.length;
}

/** Exact two-sided McNemar p: binomial(b+c, 0.5) on the discordant pairs. */
export function mcnemarExact(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  // P(X <= k) for X ~ Bin(n, 0.5), via log-space terms to stay stable for large n.
  let logC = 0; // log C(n, 0)
  let sum = 0;
  for (let i = 0; i <= k; i++) {
    if (i > 0) logC += Math.log(n - i + 1) - Math.log(i);
    sum += Math.exp(logC - n * Math.LN2);
  }
  return Math.min(1, 2 * sum);
}

/** Linear-interpolation percentile (R type 7). p in [0, 100]. NaN for empty input. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const xs = [...values].sort((x, y) => x - y);
  const h = ((xs.length - 1) * p) / 100;
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  return xs[lo]! + (xs[hi]! - xs[lo]!) * (h - lo);
}

/** Holm-Bonferroni adjusted p-values, returned in the input order. */
export function holm(pvals: readonly number[]): number[] {
  const m = pvals.length;
  const order = pvals.map((p, i) => ({ p, i })).sort((x, y) => x.p - y.p);
  const out = new Array<number>(m);
  let running = 0;
  order.forEach(({ p, i }, rank) => {
    running = Math.max(running, Math.min(1, (m - rank) * p));
    out[i] = running;
  });
  return out;
}

/** Cohen's kappa for two raters over the same items. NaN when empty. */
export function cohensKappa<T extends string | number | boolean>(x: readonly T[], y: readonly T[]): number {
  if (x.length !== y.length) throw new Error("cohensKappa: rater lengths differ");
  const n = x.length;
  if (n === 0) return Number.NaN;
  let agree = 0;
  const cx = new Map<T, number>();
  const cy = new Map<T, number>();
  for (let i = 0; i < n; i++) {
    if (x[i] === y[i]) agree++;
    cx.set(x[i]!, (cx.get(x[i]!) ?? 0) + 1);
    cy.set(y[i]!, (cy.get(y[i]!) ?? 0) + 1);
  }
  const po = agree / n;
  let pe = 0;
  for (const [label, k] of cx) pe += (k / n) * ((cy.get(label) ?? 0) / n);
  if (pe === 1) return 1;
  return (po - pe) / (1 - pe);
}

export interface PairedUnit {
  /** Resampling cluster (the host). */
  cluster: string;
  a: number;
  b: number;
}

export interface BootstrapResult {
  /** mean(b) - mean(a) over all units. */
  diff: number;
  lo: number;
  hi: number;
  n: number;
  clusters: number;
  resamples: number;
  seed: number;
}

/**
 * Cluster bootstrap of the paired difference mean(b) - mean(a): resample clusters (hosts)
 * with replacement, recompute the pooled difference, take the 2.5 / 97.5 percentiles.
 */
export function clusterBootstrapDiff(
  units: readonly PairedUnit[],
  opts: { resamples?: number; seed?: number } = {},
): BootstrapResult {
  const resamples = opts.resamples ?? 10_000;
  const seed = opts.seed ?? 20261213;
  const byCluster = new Map<string, { d: number; n: number }>();
  for (const u of units) {
    const e = byCluster.get(u.cluster) ?? { d: 0, n: 0 };
    e.d += u.b - u.a;
    e.n += 1;
    byCluster.set(u.cluster, e);
  }
  const groups = [...byCluster.values()];
  const n = units.length;
  const totalD = groups.reduce((s, g) => s + g.d, 0);
  const diff = n === 0 ? Number.NaN : totalD / n;
  if (n === 0) return { diff, lo: Number.NaN, hi: Number.NaN, n, clusters: 0, resamples, seed };
  const rng = mulberry32(seed);
  const draws: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let d = 0;
    let m = 0;
    for (let i = 0; i < groups.length; i++) {
      const g = groups[Math.floor(rng() * groups.length)]!;
      d += g.d;
      m += g.n;
    }
    draws.push(d / m);
  }
  return {
    diff,
    lo: percentile(draws, 2.5),
    hi: percentile(draws, 97.5),
    n,
    clusters: groups.length,
    resamples,
    seed,
  };
}
