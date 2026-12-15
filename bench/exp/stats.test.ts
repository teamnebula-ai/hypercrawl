import { describe, expect, it } from "vitest";
import {
  clusterBootstrapDiff,
  cohensKappa,
  holm,
  isFlaky,
  majoritySolved,
  mcnemarExact,
  mulberry32,
  percentile,
} from "./stats.js";

describe("majority of rounds", () => {
  it("solved only when strictly more than half of present rounds are solved", () => {
    expect(majoritySolved([true, true, false])).toBe(true);
    expect(majoritySolved([true, false, false])).toBe(false);
    expect(majoritySolved([true, false])).toBe(false); // tie
    expect(majoritySolved([true])).toBe(true);
    expect(majoritySolved([])).toBe(false);
  });
  it("flaky = solved in some but not all rounds", () => {
    expect(isFlaky([true, false, true])).toBe(true);
    expect(isFlaky([true, true])).toBe(false);
    expect(isFlaky([false, false])).toBe(false);
    expect(isFlaky([])).toBe(false);
  });
});

describe("exact McNemar", () => {
  it("matches hand-computed two-sided binomial p", () => {
    // b=1, c=5: n=6, P(X<=1)=(1+6)/64 -> p = 14/64
    expect(mcnemarExact(1, 5)).toBeCloseTo(14 / 64, 12);
    expect(mcnemarExact(5, 1)).toBeCloseTo(14 / 64, 12);
    // b=0, c=5: 2 * 1/32
    expect(mcnemarExact(0, 5)).toBeCloseTo(2 / 32, 12);
    // b=2, c=8: n=10, P(X<=2) = (1+10+45)/1024 -> p = 112/1024
    expect(mcnemarExact(2, 8)).toBeCloseTo(112 / 1024, 12);
  });
  it("is 1 for a balanced or empty table", () => {
    expect(mcnemarExact(3, 3)).toBe(1);
    expect(mcnemarExact(0, 0)).toBe(1);
  });
});

describe("percentile", () => {
  it("linear interpolation (type 7)", () => {
    expect(percentile([1, 2, 3, 4, 5], 50)).toBe(3);
    expect(percentile([10, 20], 50)).toBe(15);
    expect(percentile([1, 2, 3, 4, 5], 95)).toBeCloseTo(4.8, 12);
    expect(percentile([7], 95)).toBe(7);
    expect(Number.isNaN(percentile([], 50))).toBe(true);
  });
  it("does not mutate input", () => {
    const xs = [3, 1, 2];
    percentile(xs, 50);
    expect(xs).toEqual([3, 1, 2]);
  });
});

describe("Holm", () => {
  it("adjusts step-down and keeps monotone, capped at 1", () => {
    const adj = holm([0.01, 0.04, 0.03]);
    // sorted: .01*3=.03, .03*2=.06, .04*1=.04 -> monotone: .03,.06,.06
    expect(adj[0]).toBeCloseTo(0.03, 12);
    expect(adj[2]).toBeCloseTo(0.06, 12);
    expect(adj[1]).toBeCloseTo(0.06, 12);
    expect(holm([0.6, 0.9])).toEqual([1, 1]);
    expect(holm([])).toEqual([]);
  });
});

describe("Cohen's kappa", () => {
  it("known answer", () => {
    // po = 3/4; pe = .5*.25 + .5*.75 = .5; kappa = .5
    expect(cohensKappa([1, 1, 0, 0], [1, 0, 0, 0])).toBeCloseTo(0.5, 12);
    expect(cohensKappa(["a", "b", "a"], ["a", "b", "a"])).toBe(1);
  });
  it("returns 1 for perfect agreement on a single label, NaN for empty", () => {
    expect(cohensKappa([1, 1], [1, 1])).toBe(1);
    expect(Number.isNaN(cohensKappa([], []))).toBe(true);
  });
  it("throws on length mismatch", () => {
    expect(() => cohensKappa([1], [1, 2])).toThrow();
  });
});

describe("cluster bootstrap of paired difference", () => {
  const units = [
    ...Array.from({ length: 10 }, (_, i) => ({ cluster: `h${i}`, a: 0, b: 1 })),
    ...Array.from({ length: 10 }, (_, i) => ({ cluster: `g${i}`, a: 1, b: 1 })),
  ];
  it("point estimate is mean(b) - mean(a)", () => {
    const r = clusterBootstrapDiff(units, { resamples: 200, seed: 1 });
    expect(r.diff).toBeCloseTo(0.5, 12);
    expect(r.n).toBe(20);
    expect(r.clusters).toBe(20);
  });
  it("is reproducible for a fixed seed and differs across seeds", () => {
    const noisy = Array.from({ length: 30 }, (_, i) => ({ cluster: `h${i}`, a: i % 3 === 0 ? 1 : 0, b: i % 2 === 0 ? 1 : 0 }));
    const r1 = clusterBootstrapDiff(noisy, { resamples: 1000, seed: 42 });
    const r2 = clusterBootstrapDiff(noisy, { resamples: 1000, seed: 42 });
    expect(r2).toEqual(r1);
    const others = [43, 44, 45, 46, 47].map((seed) => clusterBootstrapDiff(noisy, { resamples: 300, seed }));
    expect(new Set(others.map((o) => `${o.lo}|${o.hi}`)).size).toBeGreaterThan(1);
    expect(r1.lo).toBeLessThanOrEqual(r1.diff);
    expect(r1.hi).toBeGreaterThanOrEqual(r1.diff);
  });
  it("CI excludes zero for a consistent gain and collapses for a constant difference", () => {
    const r = clusterBootstrapDiff(units, { resamples: 2000, seed: 7 });
    expect(r.lo).toBeGreaterThan(0);
    const constant = Array.from({ length: 12 }, (_, i) => ({ cluster: `c${i}`, a: 0, b: 1 }));
    const c = clusterBootstrapDiff(constant, { resamples: 500, seed: 7 });
    expect([c.lo, c.diff, c.hi]).toEqual([1, 1, 1]);
  });
  it("resamples hosts, not units: one big cluster dominates variance", () => {
    // two clusters of 50 units, opposite signs -> CI must be wide (about [-1, 1])
    const u = [
      ...Array.from({ length: 50 }, () => ({ cluster: "x", a: 0, b: 1 })),
      ...Array.from({ length: 50 }, () => ({ cluster: "y", a: 1, b: 0 })),
    ];
    const r = clusterBootstrapDiff(u, { resamples: 2000, seed: 3 });
    expect(r.diff).toBe(0);
    expect(r.lo).toBe(-1);
    expect(r.hi).toBe(1);
  });
  it("handles empty input", () => {
    const r = clusterBootstrapDiff([], { resamples: 10, seed: 1 });
    expect(r.n).toBe(0);
    expect(Number.isNaN(r.diff)).toBe(true);
  });
});

describe("rng", () => {
  it("mulberry32 is deterministic", () => {
    const a = mulberry32(5);
    const b = mulberry32(5);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });
});
