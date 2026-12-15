import { describe, expect, it } from "vitest";
import type { ExpGold } from "../types.js";
import { needleReturned, pairedMedianDiff, pairedProportionDiff, proportion, readKeysHit, summarize } from "./metrics.js";

const g = (over: Partial<ExpGold> = {}): ExpGold => ({
  pageId: "spa-x", url: "https://a.example.test/p", split: "dev", stratum: "spa", labelledHash: "h",
  read: { key: ["The ferry leaves at noon every day.", "Tickets cost four pounds.", "Dogs travel free."] },
  data: { needle: "Four Pounds", expectSuccess: true },
  status: { read: "agreed", data: "agreed" }, labellers: [], ...over,
});

describe("needleReturned (the score.ts rule: normalised needle substring of the output)", () => {
  it("is true when the normalised needle is in the output, in any output form", () => {
    expect(needleReturned(g(), "Tickets cost **four pounds**.")).toBe(true);
    expect(needleReturned(g(), '- StaticText "Tickets cost four   pounds"')).toBe(true);
    expect(needleReturned(g(), "nothing here")).toBe(false);
  });

  it("is null when gold has no scorable success needle, false when the output is missing", () => {
    expect(needleReturned(g({ data: { needle: "x", expectSuccess: false } }), "x")).toBeNull();
    expect(needleReturned(g({ status: { data: "excluded:no" } }), "four pounds")).toBeNull();
    expect(needleReturned(g(), null)).toBe(false);
  });
});

describe("readKeysHit", () => {
  it("needs every key sentence (fuzzy), null when read is not scorable", () => {
    const all = "The ferry leaves at noon every day. Tickets cost four pounds. Dogs travel free.";
    expect(readKeysHit(g(), all)).toBe(true);
    expect(readKeysHit(g(), "The ferry leaves at noon every day.")).toBe(false);
    expect(readKeysHit(g({ status: { data: "agreed" } }), all)).toBeNull();
  });
});

describe("summarize", () => {
  it("gives n, median and a bootstrap 95% CI that brackets the median", () => {
    const s = summarize([5, 1, 3, 2, 4, 100]);
    expect(s.n).toBe(6);
    expect(s.median).toBe(3.5);
    expect(s.lo).toBeLessThanOrEqual(s.median);
    expect(s.hi).toBeGreaterThanOrEqual(s.median);
    expect(summarize([]).n).toBe(0);
    expect(Number.isNaN(summarize([]).median)).toBe(true);
  });

  it("is deterministic (seeded)", () => {
    expect(summarize([1, 2, 3, 9, 12, 40])).toEqual(summarize([1, 2, 3, 9, 12, 40]));
  });
});

describe("pairedMedianDiff (b - a per pair)", () => {
  it("takes the median of per-pair differences and drops incomplete pairs", () => {
    const d = pairedMedianDiff([
      { key: "p1", a: 10, b: 15 }, { key: "p2", a: 10, b: 12 }, { key: "p3", a: 20, b: 21 },
      { key: "p4", a: 10, b: null }, { key: "p5", a: null, b: 3 },
    ]);
    expect(d.n).toBe(3);
    expect(d.median).toBe(2);
    expect(d.lo).toBeLessThanOrEqual(2);
    expect(d.hi).toBeGreaterThanOrEqual(2);
  });
});

describe("proportion and pairedProportionDiff", () => {
  it("counts successes with a bootstrap CI, skipping nulls", () => {
    const p = proportion([true, true, false, null, true]);
    expect(p).toMatchObject({ n: 4, k: 3, p: 0.75 });
    expect(p.lo).toBeLessThanOrEqual(0.75);
    expect(p.hi).toBeGreaterThanOrEqual(0.75);
  });

  it("gives mean(b) - mean(a) over complete pairs, clustered by host", () => {
    const d = pairedProportionDiff([
      { cluster: "h1", a: false, b: true }, { cluster: "h2", a: true, b: true },
      { cluster: "h3", a: false, b: false }, { cluster: "h4", a: true, b: null },
    ]);
    expect(d.n).toBe(3);
    expect(d.diff).toBeCloseTo(1 / 3);
  });
});
