import { enforceSiteOperator, serpLooksBlocked, serpResultsOffTopic, withDeadline, type SerpProvider } from "@hypercrawl/core";
import { fetchPublicText } from "./public-fetch.js";

/** Try a provider's anonymous endpoint inside the existing engine budget. */
export async function tryPublicSerp(provider: SerpProvider, query: string, budgetMs: number, validationQuery = query): Promise<string | undefined> {
  if (!provider.publicSearchUrl) return undefined;
  const url = provider.publicSearchUrl(query);
  try {
    const body = await withDeadline(fetchPublicText(url), Math.min(8000, budgetMs), provider.id);
    const parsed = provider.parse(body, url);
    const scoped = enforceSiteOperator(validationQuery, parsed);
    if (!serpLooksBlocked(body, parsed) && !scoped.ignored && !serpResultsOffTopic(validationQuery, scoped.results)) return body;
  } catch { /* The existing provider ladder reports failure if no endpoint answers. */ }
  return undefined;
}
