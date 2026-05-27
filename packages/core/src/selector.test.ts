import { describe, it, expect } from "vitest";
import * as cheerio from "cheerio";
import { rankedSelectors, resolveSelector } from "./selector.js";
import type { SelectorSet } from "@hypercrawl/shared";

const set: SelectorSet = {
  primary: { method: "by_data", selector: "shreddit-post", confidence: 0.9 },
  fallbacks: [
    { method: "by_context", selector: ".post", confidence: 0.7 },
    { method: "by_context", selector: "article", confidence: 0.8 },
  ],
};

describe("rankedSelectors", () => {
  it("puts primary first, then fallbacks by confidence desc", () => {
    expect(rankedSelectors(set).map((s) => s.selector)).toEqual([
      "shreddit-post",
      "article",
      ".post",
    ]);
  });
});

describe("resolveSelector", () => {
  it("matches the primary when present", () => {
    const $ = cheerio.load("<shreddit-post>hi</shreddit-post>");
    const r = resolveSelector($, set);
    expect(r).toMatchObject({ matched: true, selector: "shreddit-post", count: 1 });
  });
  it("falls back to the highest-confidence fallback when primary misses", () => {
    const $ = cheerio.load("<article>a</article><article>b</article>");
    const r = resolveSelector($, set);
    expect(r).toMatchObject({ matched: true, selector: "article", count: 2, confidence: 0.8 });
  });
  it("returns matched:false with the tried list when nothing matches", () => {
    const $ = cheerio.load("<div>nope</div>");
    const r = resolveSelector($, set);
    expect(r.matched).toBe(false);
    if (!r.matched) expect(r.tried).toEqual(["shreddit-post", "article", ".post"]);
  });
});
