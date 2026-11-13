import {
  extractResultCacheKey,
  type ExtractResult,
  type ResponseCache,
} from "@hypercrawl/core";

export interface ExtractWithCacheInput {
  cache?: ResponseCache;
  tenantId: string;
  domain: string;
  tool: string;
  url: string;
  fetchHtml: () => Promise<string>;
  run: (html: string) => ExtractResult;
}

export interface ExtractWithCacheOutcome {
  result: ExtractResult;
  cached: boolean;
}

/**
 * Ghost-style fast path for generated extract tools: return a TTL-cached
 * ExtractResult without fetching HTML when the cache is armed and warm.
 * Disabled caches (ttl 0) always miss and never store.
 */
export async function extractWithCache(input: ExtractWithCacheInput): Promise<ExtractWithCacheOutcome> {
  const key = extractResultCacheKey({
    tenantId: input.tenantId,
    domain: input.domain,
    tool: input.tool,
    url: input.url,
  });
  const hit = input.cache?.get(key);
  if (hit !== null && hit !== undefined) {
    try {
      return { result: JSON.parse(hit) as ExtractResult, cached: true };
    } catch {
      // Corrupt entry — refresh below.
    }
  }
  const html = await input.fetchHtml();
  const result = input.run(html);
  try {
    input.cache?.set(key, JSON.stringify(result));
  } catch {
    // Non-serializable results still return; they are simply not cached.
  }
  return { result, cached: false };
}
