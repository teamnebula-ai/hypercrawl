export interface ResponseCacheOptions {
  /** Entry lifetime in ms. 0 disables the cache entirely. */
  ttlMs: number;
  /** Hard entry cap; oldest is evicted first. */
  maxEntries: number;
  /** Injected clock for tests. */
  now?: () => number;
}

interface Entry {
  value: string;
  expiresAt: number;
}

/**
 * TTL + max-entry response cache (Ghost's GHOST_CACHE_TTL_MS /
 * GHOST_CACHE_MAX_ENTRIES).
 *
 * Matters most for monitoring: a scheduled recrawl of an unchanged page
 * otherwise refetches every time, and on metered residential bandwidth that is
 * the difference between a cheap check and an expensive one.
 *
 * Eviction is insertion-ordered via Map iteration order — set() on an existing
 * key deletes first so the entry re-enters as newest.
 */
export class ResponseCache {
  private readonly map = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(opts: ResponseCacheOptions) {
    this.ttlMs = opts.ttlMs;
    this.maxEntries = opts.maxEntries;
    this.now = opts.now ?? Date.now;
  }

  get(key: string): string | null {
    const e = this.map.get(key);
    if (!e) return null;
    if (this.now() >= e.expiresAt) {
      this.map.delete(key);
      return null;
    }
    return e.value;
  }

  set(key: string, value: string): void {
    if (this.ttlMs <= 0) return;
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: this.now() + this.ttlMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }

  size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }
}

/**
 * Build the API-replay cache key from the requested URL and extraction schema.
 * Object keys are sorted recursively so semantically identical schemas do not
 * miss the cache because their properties were inserted in a different order.
 */
export function apiReplayCacheKey(url: string, extractionSchema: unknown): string {
  return JSON.stringify([url, canonicalize(extractionSchema)]);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) out[key] = canonicalize(child);
    }
    return out;
  }
  return value;
}

function cacheLimitsFromEnv(
  env: NodeJS.ProcessEnv,
  ttlKeys: string[],
): { ttlMs: number; maxEntries: number } {
  let ttlMs = 0;
  for (const key of ttlKeys) {
    const raw = Number(env[key]);
    if (Number.isFinite(raw) && raw > 0) {
      ttlMs = raw;
      break;
    }
  }
  const maxRaw = Number(env.HYPERCRAWL_CACHE_MAX_ENTRIES ?? 200);
  return {
    ttlMs,
    maxEntries: Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : 200,
  };
}

/** Build a cache from env: HYPERCRAWL_CACHE_TTL_MS, HYPERCRAWL_CACHE_MAX_ENTRIES. */
export function cacheFromEnv(env: NodeJS.ProcessEnv = process.env): ResponseCache {
  return new ResponseCache(cacheLimitsFromEnv(env, ["HYPERCRAWL_CACHE_TTL_MS"]));
}

/**
 * Cache key for a generated extract-tool result. Tenant-scoped so one caller's
 * cached fields never leak to another; URL + tool name keep page variants apart.
 */
export function extractResultCacheKey(input: {
  tenantId: string;
  domain: string;
  tool: string;
  url: string;
}): string {
  return JSON.stringify(["extract", input.tenantId, input.domain, input.tool, input.url]);
}

/**
 * Extract-result cache from env. Prefers HYPERCRAWL_EXTRACT_CACHE_TTL_MS, then
 * falls back to HYPERCRAWL_CACHE_TTL_MS so turning on the shared cache also arms
 * the Ghost-style extract fast path. 0 / unset disables.
 */
export function extractCacheFromEnv(env: NodeJS.ProcessEnv = process.env): ResponseCache {
  return new ResponseCache(
    cacheLimitsFromEnv(env, ["HYPERCRAWL_EXTRACT_CACHE_TTL_MS", "HYPERCRAWL_CACHE_TTL_MS"]),
  );
}
