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

  // A stored selector can arrive from a hand-authored template, a registry
  // import, or a future selector-builder we don't control — not just the
  // heal-emitted shapes we've already guarded. cheerio THROWS on a malformed
  // selector (`Expected name, found :`, `Attribute selector didn't terminate`),
  // which would otherwise crash the entire live extract path. Treat a throw as
  // a non-match and keep trying the cascade.
  const malformed: SelectorSet = {
    primary: { method: "by_data", selector: 'a[href="unterminated', confidence: 0.9 },
    fallbacks: [{ method: "by_context", selector: "article", confidence: 0.8 }],
  };

  it("skips a malformed candidate and falls through to a valid one", () => {
    const $ = cheerio.load("<article>a</article>");
    let r: ReturnType<typeof resolveSelector>;
    expect(() => {
      r = resolveSelector($, malformed);
    }).not.toThrow();
    expect(r!).toMatchObject({ matched: true, selector: "article", count: 1 });
  });

  it("returns matched:false when every candidate is malformed (no throw)", () => {
    const allBad: SelectorSet = {
      primary: { method: "by_data", selector: "article:", confidence: 0.9 },
      fallbacks: [{ method: "by_context", selector: "*:boguspseudo", confidence: 0.7 }],
    };
    const $ = cheerio.load("<article>a</article>");
    let r: ReturnType<typeof resolveSelector>;
    expect(() => {
      r = resolveSelector($, allBad);
    }).not.toThrow();
    expect(r!.matched).toBe(false);
    if (!r!.matched) expect(r!.tried).toEqual(["article:", "*:boguspseudo"]);
  });
});
