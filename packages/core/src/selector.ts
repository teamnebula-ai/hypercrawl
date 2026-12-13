import type { CheerioAPI } from "cheerio";
import type { Selector, SelectorSet } from "@hypercrawl/shared";

export type ResolveResult =
  | { matched: true; selector: string; confidence: number; count: number }
  | { matched: false; tried: string[] };

export function rankedSelectors(set: SelectorSet): Selector[] {
  const fallbacks = [...set.fallbacks].sort((a, b) => b.confidence - a.confidence);
  return [set.primary, ...fallbacks];
}

// Count matches for a selector, treating a malformed selector (which cheerio/
// css-select THROWS on — e.g. `Expected name, found :`, `Attribute selector
// didn't terminate`, `Unknown pseudo-class`) as zero matches. A stored selector
// can arrive from a hand-authored template, a registry import, or a future
// selector-builder we don't fully control, so resolving must never crash the
// live extract path on one bad string — it just isn't a match. heal.ts already
// guards what it EMITS (escapeAttrValue, isSafeClassToken); this guards the
// replay/read side against any source.
function safeMatchCount($: CheerioAPI, selector: string): number {
  try {
    return $(selector).length;
  } catch {
    return 0;
  }
}

export function resolveSelector($: CheerioAPI, set: SelectorSet): ResolveResult {
  const ranked = rankedSelectors(set);
  for (const cand of ranked) {
    const count = safeMatchCount($, cand.selector);
    if (count > 0) {
      return { matched: true, selector: cand.selector, confidence: cand.confidence, count };
    }
  }
  return { matched: false, tried: ranked.map((s) => s.selector) };
}
