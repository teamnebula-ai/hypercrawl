import { describe, it, expect } from "vitest";
import { ResponseCache, type ExtractResult } from "@hypercrawl/core";
import { extractWithCache } from "./extract-cache.js";

const sample: ExtractResult = {
  fields: { title: ["Hello"] },
  misses: [],
  healed: {},
};

describe("extractWithCache", () => {
  it("fetches once and serves the second call from cache", async () => {
    let fetches = 0;
    const cache = new ResponseCache({ ttlMs: 60_000, maxEntries: 10 });
    const run = async () =>
      extractWithCache({
        cache,
        tenantId: "t",
        domain: "example.com",
        tool: "extract_title",
        url: "https://example.com/",
        fetchHtml: async () => {
          fetches += 1;
          return "<h1>Hello</h1>";
        },
        run: () => sample,
      });

    const first = await run();
    const second = await run();
    expect(first).toEqual({ result: sample, cached: false });
    expect(second).toEqual({ result: sample, cached: true });
    expect(fetches).toBe(1);
  });

  it("always fetches when the cache is disabled (ttl 0)", async () => {
    let fetches = 0;
    const cache = new ResponseCache({ ttlMs: 0, maxEntries: 10 });
    const run = () =>
      extractWithCache({
        cache,
        tenantId: "t",
        domain: "example.com",
        tool: "extract_title",
        url: "https://example.com/",
        fetchHtml: async () => {
          fetches += 1;
          return "<h1>Hello</h1>";
        },
        run: () => sample,
      });
    await run();
    await run();
    expect(fetches).toBe(2);
  });

  it("refreshes after a corrupt cache entry", async () => {
    let fetches = 0;
    const cache = new ResponseCache({ ttlMs: 60_000, maxEntries: 10 });
    cache.set(
      JSON.stringify(["extract", "t", "example.com", "extract_title", "https://example.com/"]),
      "{not-json",
    );
    const out = await extractWithCache({
      cache,
      tenantId: "t",
      domain: "example.com",
      tool: "extract_title",
      url: "https://example.com/",
      fetchHtml: async () => {
        fetches += 1;
        return "<h1>Hello</h1>";
      },
      run: () => sample,
    });
    expect(out.cached).toBe(false);
    expect(fetches).toBe(1);
    expect(out.result).toEqual(sample);
  });
});
