import { getSerpProvider, inferSerpNavigation, isSerpNavigationTopic, rankRelevantSerpResults, serpLooksBlocked, withDeadline, type SerpResult } from "@hypercrawl/core";
import type { SearchMeasurement } from "./search-measurement.js";

/** One same-SearXNG read; never a browser, credential-bearing page or paid provider. */
export async function recoverSerpTopic(
  query: string, results: SerpResult[], budgetMs: number, measurement: SearchMeasurement,
  fetchSearxng: (query: string, signal: AbortSignal) => Promise<string>,
): Promise<{ results: SerpResult[]; addedCount: number }> {
  const unchanged = { results, addedCount: 0 };
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) return unchanged;
  const hint = inferSerpNavigation(query, results);
  if (!hint || results.some(result => isSerpNavigationTopic(hint, result))) return unchanged;
  const controller = new AbortController();
  const started = performance.now();
  try {
    const body = await measurement.measure("provider", () => withDeadline(
      fetchSearxng(hint.query, controller.signal), Math.min(budgetMs, 3000), "searxng",
    ));
    const parsed = getSerpProvider("searxng")!.parse(body, "");
    if (serpLooksBlocked(body, parsed, { json: true })) {
      measurement.attempt("searxng", "blocked", started, parsed.length, 0, "topic_recovery");
      return unchanged;
    }
    return measurement.measureSync("filter", () => {
      const known = new Set(results.map(result => result.url));
      const added = parsed.filter(result => {
        if (!isSerpNavigationTopic(hint, result) || known.has(result.url)) return false;
        known.add(result.url);
        return true;
      });
      const ranked = rankRelevantSerpResults(query, [...results, ...added]);
      const addedCount = added.filter(result => ranked.includes(result)).length;
      measurement.attempt("searxng", addedCount ? "results" : "off_topic", started, parsed.length, addedCount, "topic_recovery");
      return addedCount > 0 ? { results: ranked, addedCount } : unchanged;
    });
  } catch {
    // An optional lookup failure must not turn a valid original answer into a 503.
    measurement.attempt("searxng", "transport_error", started, undefined, undefined, "topic_recovery");
    return unchanged;
  } finally { controller.abort(); }
}
