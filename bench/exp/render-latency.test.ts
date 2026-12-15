import { describe, it, expect } from "vitest";
import { bootstrapMedianCI, fixturePages, FIXTURE_PATHS, pairedMedianDiff, shuffled, summarize, type PageRow } from "./render-latency.js";
import { mulberry32 } from "./stats.js";

const row = (config: string, url: string, round: number, ms: number, occ = 0): PageRow => ({
  config,
  url,
  round,
  ms,
  cpuMs: ms / 2,
  ok: true,
  occ,
});

describe("render-latency bench", () => {
  it("pairs each config's page with the baseline's same page, round and repeat", () => {
    const rows: PageRow[] = [];
    for (let round = 1; round <= 5; round++) {
      for (const url of ["/a", "/b", "/c"]) {
        for (let occ = 0; occ < 2; occ++) {
          rows.push(row("base", url, round, 100 + round + occ, occ));
          rows.push(row("slow", url, round, 130 + round + occ, occ));
        }
      }
    }
    const d = pairedMedianDiff(rows, "base", "slow", "ms");
    expect(d.n).toBe(30);
    expect(d.median).toBe(30);
    expect(d.lo).toBe(30);
    expect(d.hi).toBe(30);
  });

  it("drops failed renders from the pairing", () => {
    const rows = [row("base", "/a", 1, 100), { ...row("x", "/a", 1, 500), ok: false }, row("base", "/b", 1, 100), row("x", "/b", 1, 110)];
    expect(pairedMedianDiff(rows, "base", "x", "ms")).toMatchObject({ n: 1, median: 10 });
  });

  it("gives a median CI that contains the sample median", () => {
    const xs = Array.from({ length: 40 }, (_, i) => 100 + ((i * 37) % 23));
    const [lo, hi] = bootstrapMedianCI(xs);
    const sorted = [...xs].sort((a, b) => a - b);
    const med = (sorted[19]! + sorted[20]!) / 2;
    expect(lo).toBeLessThanOrEqual(med);
    expect(hi).toBeGreaterThanOrEqual(med);
  });

  it("interleaves configs in a seeded, complete order", () => {
    const order = shuffled(["a", "b", "c", "d"], mulberry32(1));
    expect([...order].sort()).toEqual(["a", "b", "c", "d"]);
    expect(shuffled(["a", "b", "c", "d"], mulberry32(1))).toEqual(order);
  });

  it("serves only generated fixtures, including JS-heavy ones", () => {
    const pages = fixturePages();
    for (const p of FIXTURE_PATHS) expect(pages[p]?.type).toBe("text/html");
    expect(pages["/js-heavy"]!.body).toContain("<script>");
    expect(summarize([row("base", "/a", 1, 100), row("x", "/a", 1, 120)], ["base", "x"])).toContain("| x | 1 |");
  });
});
