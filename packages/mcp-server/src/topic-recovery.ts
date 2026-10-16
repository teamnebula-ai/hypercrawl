import { getSerpProvider, inferSerpNavigation, isSerpNavigationTopic, rankRelevantSerpResults, serpLooksBlocked, withDeadline, type SerpResult } from "@hypercrawl/core";
import type { SearchMeasurement } from "./search-measurement.js";
import { validSearxngResponse } from "./searxng-health.js";

/** One same-SearXNG read; its configured upstream can be metered. Never a browser or private page. */
export async function recoverSerpTopic(
  query: string, results: SerpResult[], budgetMs: number, measurement: SearchMeasurement,
  fetchSearxng: (query: string, signal: AbortSignal) => Promise<string>,
  observe?: (result: { body?: string; accepted: boolean }) => void,
): Promise<{ results: SerpResult[]; addedCount: number }> {
  const unchanged = { results, addedCount: 0 };
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) return unchanged;
  const hint = inferSerpNavigation(query, results);
  if (!hint || results.some(result => isSerpNavigationTopic(hint, result))) return unchanged;
  const controller = new AbortController();
  const started = performance.now();
  let body: string | undefined;
  let accepted = false;
  try {
    body = await measurement.measure("provider", () => withDeadline(
      fetchSearxng(hint.query, controller.signal), Math.min(budgetMs, 3000), "searxng",
    ));
    if (!validSearxngResponse(body)) {
      measurement.attempt("searxng", "blocked", started, 0, 0, "topic_recovery");
      return unchanged;
    }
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
      accepted = addedCount > 0;
      measurement.attempt("searxng", addedCount ? "results" : "off_topic", started, parsed.length, addedCount, "topic_recovery");
      return addedCount > 0 ? { results: ranked, addedCount } : unchanged;
    });
  } catch {
    // An optional lookup failure must not turn a valid original answer into a 503.
    measurement.attempt("searxng", "transport_error", started, undefined, undefined, "topic_recovery");
    return unchanged;
  } finally {
    controller.abort();
    observe?.({ ...(body !== undefined ? { body } : {}), accepted });
  }
}
