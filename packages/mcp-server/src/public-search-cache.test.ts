import { describe, expect, it } from "vitest";
import { PublicSearchCache, searchStateKey } from "./public-search-cache.js";

const answer = (title = "Coffee") => ({
  query: "coffee",
  provider: "searxng",
  results: [{ url: "https://coffee.test", title }],
});

describe("bounded public search cache", () => {
  it("evicts the least-recently-used entry without extending expiry on a hit", () => {
    let now = 0;
    const cache = new PublicSearchCache({ maxEntries: 2, maxAgeMs: 10, now: () => now });
    cache.put("a", answer());
    cache.put("b", answer());
    now = 9;
    expect(cache.get("a")).toBeDefined();
    cache.put("c", answer());
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBeDefined();
    now = 10;
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("c")).toBeDefined();
  });

  it("enforces total and individual UTF-8 byte limits", () => {
    const bytes = Buffer.byteLength(JSON.stringify(answer())) + 1;
    const cache = new PublicSearchCache({ maxBytes: bytes * 2, maxEntryBytes: bytes * 2 });
    cache.put("a", answer());
    cache.put("b", answer());
    cache.put("c", answer());
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBeDefined();
    expect(cache.put("d", answer("猫".repeat(bytes)))).toBe(false);
    expect(cache.get("d")).toBeUndefined();
  });

  it("copies stored and returned answers", () => {
    const cache = new PublicSearchCache();
    const original = answer();
    cache.put("a", original);
    original.results[0]!.title = "Changed";
    const hit = cache.get("a")!;
    expect(hit.answer.results[0]!.title).toBe("Coffee");
    hit.answer.results.length = 0;
    expect(cache.get("a")!.answer.results).toHaveLength(1);
  });

  it("includes tenant, exact query, context, provider, cap, and configuration in the key", () => {
    const base = searchStateKey("tenant-a", "Coffee", undefined, 5, "flight", "v1");
    expect(base).toMatch(/^[a-f0-9]{64}$/);
    for (const changed of [
      searchStateKey("tenant-b", "Coffee", undefined, 5, "flight", "v1"),
      searchStateKey("tenant-a", "coffee", undefined, 5, "flight", "v1"),
      searchStateKey("tenant-a", "Coffee", undefined, 5, "models", "v1"),
      searchStateKey("tenant-a", "Coffee", "bing", 5, "flight", "v1"),
      searchStateKey("tenant-a", "Coffee", undefined, 1, "flight", "v1"),
      searchStateKey("tenant-a", "Coffee", undefined, 5, "flight", "v2"),
    ]) {
      expect(changed).not.toBe(base);
    }
  });
});
