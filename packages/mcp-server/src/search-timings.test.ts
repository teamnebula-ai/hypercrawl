import { afterEach, describe, expect, it, vi } from "vitest";
// Keep anonymous transport deterministic; individual tests supply its response.
vi.mock("./public-fetch.js", async original => ({
  ...await original<typeof import("./public-fetch.js")>(),
  fetchPublicText: vi.fn(async () => { throw new Error("anonymous transport unavailable"); }),
}));
import { buildRestFacadeDeps } from "./rest-wiring.js";
import type { ServerDeps } from "./index.js";

const realFetch = globalThis.fetch;

function deps(): ServerDeps {
  return {
    fetchHtml: async () => "",
    registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
    tenantId: "tenant-a",
    version: "test",
  } as ServerDeps;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe("REST search timings", () => {
  it("reports provider and filter work, then zero provider work on a cache hit", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://searx.test");
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      results: [{ url: "https://coffee.test", title: "Coffee", content: "coffee" }],
    })));
    vi.stubGlobal("fetch", fetch);
    const rest = buildRestFacadeDeps(deps(), {});
    const first = await rest.search("coffee", {}) as {
      timings: { cacheMs: number; providerMs: number; filterMs: number };
      providerAttempts: Array<{ provider: string; outcome: string; rawCount?: number; acceptedCount?: number }>;
    };
    expect(first.timings).toEqual(expect.objectContaining({ providerMs: expect.any(Number), filterMs: expect.any(Number) }));
    expect(first.providerAttempts).toEqual([
      expect.objectContaining({ provider: "searxng", outcome: "results", rawCount: 1, acceptedCount: 1 }),
    ]);

    const hit = await rest.search("coffee", {}) as typeof first;
    expect(hit.timings.providerMs).toBe(0);
    expect(hit.timings.filterMs).toBe(0);
    expect(hit.providerAttempts).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps terminal diagnostics free of query and source data", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://searx.test");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline https://secret.test"); }));
    const rest = buildRestFacadeDeps(deps(), {});
    await expect(rest.search("private-query", { cache: false })).rejects.toMatchObject({
      name: "SearchFailure",
      diagnostics: { providerAttempts: expect.arrayContaining([expect.objectContaining({ outcome: "transport_error" })]) },
    });
    try {
      await rest.search("private-query", { cache: false });
    } catch (error) {
      expect(JSON.stringify((error as { diagnostics: unknown }).diagnostics)).not.toContain("private-query");
      expect(JSON.stringify((error as { diagnostics: unknown }).diagnostics)).not.toContain("secret.test");
    }
  });

  it("reports crawl fetch and conversion timings on success and failure", async () => {
    const rest = buildRestFacadeDeps({
      ...deps(),
      fetchHtml: async () => "<h1>Coffee</h1>",
    }, {});
    expect(await rest.crawl("https://coffee.test", {})).toMatchObject({
      markdown: "# Coffee",
      timings: { totalMs: expect.any(Number), fetchMs: expect.any(Number), convertMs: expect.any(Number) },
    });

    const failed = buildRestFacadeDeps({
      ...deps(),
      fetchHtml: async () => { throw new Error("offline"); },
    }, {});
    expect(await failed.crawl("https://coffee.test", {})).toMatchObject({
      blocked: true,
      timings: { totalMs: expect.any(Number), fetchMs: expect.any(Number), convertMs: 0 },
    });
  });
});
