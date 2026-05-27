import type { CheerioAPI } from "cheerio";
import type { Selector, SelectorSet } from "@hypercrawl/shared";

export type ResolveResult =
  | { matched: true; selector: string; confidence: number; count: number }
  | { matched: false; tried: string[] };

export function rankedSelectors(set: SelectorSet): Selector[] {
  const fallbacks = [...set.fallbacks].sort((a, b) => b.confidence - a.confidence);
  return [set.primary, ...fallbacks];
}

export function resolveSelector($: CheerioAPI, set: SelectorSet): ResolveResult {
  const ranked = rankedSelectors(set);
  for (const cand of ranked) {
    const count = $(cand.selector).length;
    if (count > 0) {
      return { matched: true, selector: cand.selector, confidence: cand.confidence, count };
    }
  }
  return { matched: false, tried: ranked.map((s) => s.selector) };
}
