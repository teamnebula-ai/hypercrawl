import { describe, it, expect } from "vitest";
import {
  apiReplayCacheKey,
  cacheFromEnv,
  extractCacheFromEnv,
  extractResultCacheKey,
  ResponseCache,
} from "./cache.js";

describe("ResponseCache", () => {
  it("returns a stored value before the TTL elapses", () => {
    let now = 0;
    const c = new ResponseCache({ ttlMs: 100, maxEntries: 10, now: () => now });
    c.set("k", "v");
    now = 50;
    expect(c.get("k")).toBe("v");
  });

  it("expires a value after the TTL", () => {
    let now = 0;
    const c = new ResponseCache({ ttlMs: 100, maxEntries: 10, now: () => now });
    c.set("k", "v");
    now = 101;
    expect(c.get("k")).toBeNull();
  });

  it("returns null for a key never set", () => {
    expect(new ResponseCache({ ttlMs: 100, maxEntries: 10 }).get("nope")).toBeNull();
  });

  it("evicts the oldest entry past maxEntries", () => {
    const c = new ResponseCache({ ttlMs: 1000, maxEntries: 2 });
    c.set("a", "1");
    c.set("b", "2");
    c.set("c", "3");
    expect(c.size()).toBe(2);
    expect(c.get("a")).toBeNull();
    expect(c.get("c")).toBe("3");
  });

  it("overwrites rather than duplicating on repeat set", () => {
    const c = new ResponseCache({ ttlMs: 1000, maxEntries: 5 });
    c.set("k", "1");
    c.set("k", "2");
    expect(c.size()).toBe(1);
    expect(c.get("k")).toBe("2");
  });

  it("drops an expired entry from size on read", () => {
    let now = 0;
    const c = new ResponseCache({ ttlMs: 10, maxEntries: 5, now: () => now });
    c.set("k", "v");
    now = 20;
    c.get("k");
    expect(c.size()).toBe(0);
  });

  it("ignores set when ttlMs is 0", () => {
    const c = new ResponseCache({ ttlMs: 0, maxEntries: 5 });
    c.set("k", "v");
    expect(c.size()).toBe(0);
    expect(c.get("k")).toBeNull();
  });

  it("clear empties the cache", () => {
    const c = new ResponseCache({ ttlMs: 1000, maxEntries: 5 });
    c.set("k", "v");
    c.clear();
    expect(c.size()).toBe(0);
  });
});

describe("apiReplayCacheKey", () => {
  it("is stable across object key insertion order", () => {
    const a = apiReplayCacheKey("https://example.com/p/1", { fields: { title: "string", price: "number" } });
    const b = apiReplayCacheKey("https://example.com/p/1", { fields: { price: "number", title: "string" } });
    const c = apiReplayCacheKey("https://example.com/p/2", { fields: { price: "number", title: "string" } });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe("cacheFromEnv", () => {
  it("fails closed when cache limits are malformed", () => {
    const cache = cacheFromEnv({
      HYPERCRAWL_CACHE_TTL_MS: "NaN",
      HYPERCRAWL_CACHE_MAX_ENTRIES: "NaN",
    });
    for (let index = 0; index < 1_000; index += 1) cache.set(String(index), "value");
    expect(cache.size()).toBe(0);
  });

  it("uses the safe entry default when only the max-entry value is malformed", () => {
    const cache = cacheFromEnv({
      HYPERCRAWL_CACHE_TTL_MS: "1000",
      HYPERCRAWL_CACHE_MAX_ENTRIES: "not-a-number",
    });
    for (let index = 0; index < 201; index += 1) cache.set(String(index), "value");
    expect(cache.size()).toBe(200);
    expect(cache.get("0")).toBeNull();
  });
});

describe("extractResultCacheKey", () => {
  it("is stable for the same tenant/domain/tool/url", () => {
    const a = extractResultCacheKey({
      tenantId: "acme",
      domain: "news.ycombinator.com",
      tool: "extract_stories",
      url: "https://news.ycombinator.com/",
    });
    const b = extractResultCacheKey({
      tenantId: "acme",
      domain: "news.ycombinator.com",
      tool: "extract_stories",
      url: "https://news.ycombinator.com/",
    });
    expect(a).toBe(b);
  });

  it("differs across tenant, tool, or url", () => {
    const base = {
      tenantId: "acme",
      domain: "news.ycombinator.com",
      tool: "extract_stories",
      url: "https://news.ycombinator.com/",
    };
    expect(extractResultCacheKey({ ...base, tenantId: "other" })).not.toBe(extractResultCacheKey(base));
    expect(extractResultCacheKey({ ...base, tool: "other" })).not.toBe(extractResultCacheKey(base));
    expect(extractResultCacheKey({ ...base, url: "https://news.ycombinator.com/newest" })).not.toBe(
      extractResultCacheKey(base),
    );
  });
});

describe("extractCacheFromEnv", () => {
  it("prefers HYPERCRAWL_EXTRACT_CACHE_TTL_MS over the shared response-cache TTL", () => {
    const cache = extractCacheFromEnv({
      HYPERCRAWL_EXTRACT_CACHE_TTL_MS: "5000",
      HYPERCRAWL_CACHE_TTL_MS: "1000",
      HYPERCRAWL_CACHE_MAX_ENTRIES: "10",
    });
    cache.set("k", "v");
    expect(cache.get("k")).toBe("v");
  });

  it("falls back to HYPERCRAWL_CACHE_TTL_MS when extract TTL is unset", () => {
    const cache = extractCacheFromEnv({
      HYPERCRAWL_CACHE_TTL_MS: "1000",
      HYPERCRAWL_CACHE_MAX_ENTRIES: "10",
    });
    cache.set("k", "v");
    expect(cache.get("k")).toBe("v");
  });

  it("stays disabled when neither TTL is set", () => {
    const cache = extractCacheFromEnv({});
    cache.set("k", "v");
    expect(cache.size()).toBe(0);
  });
});
