import { afterEach, describe, expect, it, vi } from "vitest";
// Keep anonymous transport deterministic; individual tests supply its response.
vi.mock("./public-fetch.js", async original => ({
  ...await original<typeof import("./public-fetch.js")>(),
  fetchPublicText: vi.fn(async () => { throw new Error("anonymous transport unavailable"); }),
}));
import { buildRestFacadeDeps } from "./rest-wiring.js";
import { handleRest } from "./rest-facade.js";
import type { ServerDeps } from "./index.js";

const realFetch = globalThis.fetch;

function deps(): ServerDeps {
  return {
    fetchHtml: async () => "",
    registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
    tenantId: "default-tenant",
    version: "test",
  } as ServerDeps;
}

function request(key: string, body: Record<string, unknown> = {}) {
  return {
    method: "POST" as const,
    path: "/v1/search",
    headers: { authorization: `Bearer ${key}` },
    body: { query: "coffee", ...body },
  };
}

function searxAnswer(title = "Coffee") {
  return new Response(JSON.stringify({
    results: [{ url: "https://coffee.test/article", title, content: "coffee research" }],
  }));
}

describe("public SearXNG search caching", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it("reuses and clones successful answers, and coalesces concurrent requests", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://searx.test");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetch = vi.fn(async () => {
      await gate;
      return searxAnswer();
    });
    vi.stubGlobal("fetch", fetch);
    const rest = buildRestFacadeDeps(deps(), {});

    const firstPending = rest.search("coffee", {});
    const secondPending = rest.search("coffee", {});
    expect(fetch).toHaveBeenCalledTimes(1);
    release();
    const first = await firstPending as { cache: { status: string }; results: { title: string }[] };
    const second = await secondPending as { cache: { status: string }; results: { title: string }[] };
    expect(first.cache.status).toBe("miss");
    expect(second.cache.status).toBe("miss");
    first.results[0]!.title = "Changed";
    expect(second.results[0]!.title).toBe("Coffee");

    const hit = await rest.search("coffee", {}) as { cache: { status: string }; results: unknown[] };
    expect(hit.cache.status).toBe("hit");
    expect(hit.results).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps tenants, context, caps, and provider preference isolated", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://searx.test");
    const fetch = vi.fn(async () => searxAnswer());
    vi.stubGlobal("fetch", fetch);
    const rest = buildRestFacadeDeps(deps(), {
      resolveTenant: async (key) => ({ tenantId: key, permissions: ["search"] }),
    });

    expect((await handleRest(request("tenant-a"), rest)).status).toBe(200);
    expect((await handleRest(request("tenant-b"), rest)).status).toBe(200);
    expect((await handleRest(request("tenant-a", { context: "flight" }), rest)).status).toBe(200);
    expect((await handleRest(request("tenant-a", { maxResults: 1 }), rest)).status).toBe(200);
    expect((await handleRest(request("tenant-a", { provider: "searxng" }), rest)).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("bypasses and invalidates the matching entry for a fresh search", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://searx.test");
    const fetch = vi.fn(async () => searxAnswer());
    vi.stubGlobal("fetch", fetch);
    const rest = buildRestFacadeDeps(deps(), {});

    await rest.search("coffee", {});
    expect((await rest.search("coffee", { cache: false }) as { cache: { status: string } }).cache.status).toBe("bypass");
    expect((await rest.search("coffee", {}) as { cache: { status: string } }).cache.status).toBe("miss");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not cache a failed provider response containing rows", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://searx.test");
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ results: [{ url: "https://junk.test", title: "Junk" }] }), { status: 503 }))
      .mockResolvedValueOnce(searxAnswer());
    vi.stubGlobal("fetch", fetch);
    const rest = buildRestFacadeDeps({ ...deps(), fetchHtml: async () => { throw new Error("offline"); } }, {});

    await expect(rest.search("coffee", {})).rejects.toThrow();
    const second = await rest.search("coffee", {}) as { cache: { status: string } };
    expect(second.cache.status).toBe("miss");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects a non-boolean cache option before dispatch", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://searx.test");
    const fetch = vi.fn(async () => searxAnswer());
    vi.stubGlobal("fetch", fetch);
    const rest = buildRestFacadeDeps(deps(), { resolveTenant: async () => ({ tenantId: "a", permissions: ["search"] }) });
    const result = await handleRest(request("key", { cache: "yes" }), rest);
    expect(result.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
});
