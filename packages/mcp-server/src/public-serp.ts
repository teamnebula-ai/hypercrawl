import { enforceSiteOperator, rankRelevantSerpResults, serpLooksBlocked, serpResultsOffTopic, withDeadline, type SerpProvider } from "@hypercrawl/core";
import { fetchPublicText } from "./public-fetch.js";
import { elapsedMilliseconds, type PublicHttpAttempt } from "./search-measurement.js";

/** Anonymous endpoints share half the engine slice, leaving time for its browser fallback. */
export async function tryPublicSerp(
  provider: SerpProvider, query: string, budgetMs: number, validationQuery = query,
  onAttempt?: (attempt: PublicHttpAttempt) => void,
): Promise<string | undefined> {
  if (provider.json || !provider.publicSearchUrl || !Number.isFinite(budgetMs) || budgetMs <= 0) return undefined;
  const urls = [...new Set([provider.publicSearchUrl(query), provider.searchUrl(query)])];
  const deadline = performance.now() + Math.min(8000, budgetMs / 2);
  for (const [index, url] of urls.entries()) {
    // Reserve a fair slice for HTML even if RSS/Lite never responds.
    const sliceMs = Math.floor((deadline - performance.now()) / (urls.length - index));
    if (sliceMs <= 0) break;
    const started = performance.now();
    const controller = new AbortController();
    let outcome: PublicHttpAttempt["outcome"] = "transport_error";
    let rawCount: number | undefined;
    let acceptedCount: number | undefined;
    try {
      const body = await withDeadline(fetchPublicText(url, { signal: controller.signal }), sliceMs, provider.id);
      const parsed = provider.parse(body, url);
      const scoped = enforceSiteOperator(validationQuery, parsed);
      const relevant = rankRelevantSerpResults(validationQuery, scoped.results);
      rawCount = parsed.length;
      acceptedCount = relevant.length;
      const offTopic = scoped.ignored || serpResultsOffTopic(validationQuery, scoped.results) ||
        (scoped.results.length > 0 && relevant.length === 0);
      outcome = offTopic ? "off_topic" : serpLooksBlocked(body, parsed) ? "blocked"
        : relevant.length > 0 ? "results" : "empty";
      if (outcome === "results" || outcome === "empty") return body;
    } catch { /* Only fixed labels are exposed; provider errors may contain request details. */ }
    finally {
      controller.abort(); // Stop request/socket/body work when its slice ends, including after a deadline race.
      onAttempt?.({ provider: provider.id, route: index === 0 ? "anonymous_primary" : "anonymous_html",
        outcome, durationMs: elapsedMilliseconds(started, performance.now()),
        ...(rawCount !== undefined ? { rawCount, acceptedCount } : {}) });
    }
  }
  return undefined;
}
