import { describe, expect, it } from "vitest";
import {
  armOrder,
  bootstrapMedianCI,
  median,
  parseServerStartArgs,
  renderTable,
  summarizePairs,
  type StartPair,
} from "./server-start.js";

describe("armOrder", () => {
  it("alternates which arm goes first, pair by pair", () => {
    expect(armOrder(4)).toEqual([
      ["base", "branch"],
      ["branch", "base"],
      ["base", "branch"],
      ["branch", "base"],
    ]);
  });
  it("is empty for n = 0", () => {
    expect(armOrder(0)).toEqual([]);
  });
});

describe("median", () => {
  it("is the middle value, or the mean of the two middle values", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
  it("is NaN when empty", () => {
    expect(median([])).toBeNaN();
  });
});

describe("bootstrapMedianCI", () => {
  it("brackets the sample median and is reproducible for a seed", () => {
    const xs = [10, 12, 11, 13, 9, 30, 10, 11, 12, 10];
    const a = bootstrapMedianCI(xs, { resamples: 2000, seed: 7 });
    const b = bootstrapMedianCI(xs, { resamples: 2000, seed: 7 });
    expect(a).toEqual(b);
    expect(a.median).toBe(median(xs));
    expect(a.lo).toBeLessThanOrEqual(a.median);
    expect(a.hi).toBeGreaterThanOrEqual(a.median);
  });
  it("collapses to the value for a constant sample", () => {
    expect(bootstrapMedianCI([5, 5, 5], { resamples: 100, seed: 1 })).toMatchObject({ median: 5, lo: 5, hi: 5 });
  });
});

describe("summarizePairs", () => {
  const pairs: StartPair[] = Array.from({ length: 20 }, (_, i) => ({
    base: { initialize: 900 + i, toolsList: 905 + i, firstCall: 920 + i },
    branch: { initialize: 400 + i, toolsList: 405 + i, firstCall: 420 + i },
  }));

  it("reports per-arm medians, the paired difference and the speedup with CIs", () => {
    const s = summarizePairs(pairs, { resamples: 1000, seed: 3 });
    expect(s.n).toBe(20);
    expect(s.firstCall.base.median).toBe(929.5);
    expect(s.firstCall.branch.median).toBe(429.5);
    // Every pair differs by exactly -500 ms.
    expect(s.firstCall.diff).toMatchObject({ median: -500, lo: -500, hi: -500 });
    expect(s.firstCall.speedup.point).toBeCloseTo(1 - 429.5 / 929.5, 10);
    expect(s.firstCall.speedup.lo).toBeLessThanOrEqual(s.firstCall.speedup.point);
    expect(s.firstCall.speedup.hi).toBeGreaterThanOrEqual(s.firstCall.speedup.point);
    expect(s.initialize.base.median).toBe(909.5);
    expect(s.toolsList.branch.median).toBe(414.5);
  });

  it("meets the bar only when the point speedup is at least the bar", () => {
    expect(summarizePairs(pairs, { resamples: 200, seed: 3, bar: 0.4 }).meetsBar).toBe(true);
    expect(summarizePairs(pairs, { resamples: 200, seed: 3, bar: 0.6 }).meetsBar).toBe(false);
  });

  it("renders a markdown table naming n and both arms", () => {
    const md = renderTable(summarizePairs(pairs, { resamples: 200, seed: 3 }), { base: "af874bd", branch: "p8-w1-s2" });
    expect(md).toContain("n = 20");
    expect(md).toContain("af874bd");
    expect(md).toContain("p8-w1-s2");
    expect(md).toMatch(/first tool call/);
  });
});

describe("parseServerStartArgs", () => {
  it("reads the two checkouts, their databases, n and the output dir", () => {
    const a = parseServerStartArgs([
      "--base", "/b", "--branch", "/w", "--base-db", "postgres://x/b", "--branch-db", "postgres://x/w", "--n", "24", "--out", "/o",
    ]);
    expect(a).toEqual({
      base: "/b", branch: "/w", baseDb: "postgres://x/b", branchDb: "postgres://x/w", n: 24, out: "/o", warmup: 2, toolset: undefined,
    });
  });
  it("refuses fewer than 20 pairs and missing checkouts", () => {
    expect(() => parseServerStartArgs(["--base", "/b", "--branch", "/w", "--base-db", "u", "--branch-db", "u", "--n", "5", "--out", "/o"])).toThrow(/n/);
    expect(() => parseServerStartArgs(["--branch", "/w"])).toThrow(/--base/);
  });
});
