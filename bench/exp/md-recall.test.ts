import { describe, it, expect } from "vitest";
import { recallByStratum } from "./md-recall.js";
import type { ExpGold } from "./types.js";

const gold = (pageId: string, stratum: ExpGold["stratum"], key: string[], needle?: string): ExpGold => ({
  pageId,
  url: `https://example.test/${pageId}`,
  split: "dev",
  stratum,
  labelledHash: "h",
  read: { key },
  ...(needle ? { data: { needle, expectSuccess: true } } : {}),
  status: { read: "agreed", ...(needle ? { data: "agreed" } : {}) },
  labellers: ["t"],
});

describe("recallByStratum", () => {
  it("counts key sentences and needles per stratum using the supplied converter", () => {
    const pages: Record<string, string> = { a: "alpha beta gamma", b: "delta", c: "zzz" };
    const res = recallByStratum(
      [gold("a", "docs", ["alpha beta gamma", "nothing here at all"], "gamma"), gold("b", "docs", ["delta"]), gold("c", "article", ["zzz"], "missing")],
      (id) => pages[id] ?? null,
      (h) => h,
    );
    expect(res.docs).toEqual({ pages: 2, readOk: 1, keysTotal: 3, keysFound: 2, needlePages: 1, needleFound: 1 });
    expect(res.article).toEqual({ pages: 1, readOk: 1, keysTotal: 1, keysFound: 1, needlePages: 1, needleFound: 0 });
  });

  it("skips pages with no snapshot", () => {
    expect(recallByStratum([gold("x", "docs", ["k"])], () => null, (h) => h)).toEqual({});
  });
});
