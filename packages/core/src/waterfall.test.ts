import { describe, it, expect, vi } from "vitest";
import { acquireData, learnApiFromCaptured, selectRelevantRecords, isUsefulReplayPayload } from "./waterfall.js";
import type { AcquireDeps } from "./waterfall.js";
import type { CapturedRequest } from "./api-replay.js";
import type { ApiReplayResult } from "./api-replay.js";
import type { CapturedResponse } from "./network.js";
import { apiReplayCacheKey, ResponseCache } from "./cache.js";

const REQ: CapturedRequest = {
  url: "https://api.shop.com/products",
  method: "GET",
  headers: { accept: "application/json" },
};

describe("acquireData waterfall", () => {
  it("(a) findApiTemplate hit replays the stored request and never touches the browser", async () => {
    const replay = vi.fn(
      async (): Promise<ApiReplayResult> => ({ ok: true, status: 200, data: { items: ["widget-42"] } }),
    );
    const fetchHtml = vi.fn(async () => "<html>unused</html>");
    const deps: AcquireDeps = {
      replay,
      fetchHtml,
      findApiTemplate: () => ({ request: REQ }),
      cookies: "session=abc",
    };

    const result = await acquireData("https://shop.com/p", "widget-42", deps);

    expect(result.source).toBe("api-replay");
    expect(result.data).toEqual({ items: ["widget-42"] });
    expect(replay).toHaveBeenCalledWith(REQ, { cookies: "session=abc" });
    expect(fetchHtml).not.toHaveBeenCalled();
  });

  it("caches successful API replay by URL plus extraction schema", async () => {
    const replay = vi.fn(
      async (): Promise<ApiReplayResult> => ({ ok: true, status: 200, data: { title: "Widget" } }),
    );
    const cache = new ResponseCache({ ttlMs: 1_000, maxEntries: 10 });
    const common: AcquireDeps = {
      replay,
      responseCache: cache,
      cacheScope: "tenant-a",
      extractionSchema: { title: "string" },
      fetchHtml: vi.fn(async () => "unused"),
      findApiTemplate: () => ({ request: REQ }),
    };

    const first = await acquireData("https://shop.com/p", "", common);
    const second = await acquireData("https://shop.com/p", "", common);
    const otherSchema = await acquireData("https://shop.com/p", "", {
      ...common,
      extractionSchema: { price: "number" },
    });

    expect(first.cached).toBeUndefined();
    expect(second).toMatchObject({ source: "api-replay", data: { title: "Widget" }, cached: true });
    expect(otherSchema.cached).toBeUndefined();
    expect(replay).toHaveBeenCalledTimes(2);
  });

  it("partitions replay cache entries by tenant scope", async () => {
    const replay = vi.fn(async (): Promise<ApiReplayResult> => ({ ok: true, status: 200, data: { ok: true } }));
    const cache = new ResponseCache({ ttlMs: 1_000, maxEntries: 10 });
    const common: AcquireDeps = {
      replay,
      responseCache: cache,
      extractionSchema: { ok: "boolean" },
      fetchHtml: vi.fn(async () => "unused"),
      findApiTemplate: () => ({ request: REQ }),
    };
    await acquireData("https://shop.com/p", "", { ...common, cacheScope: "tenant-a" });
    await acquireData("https://shop.com/p", "", { ...common, cacheScope: "tenant-b" });
    expect(replay).toHaveBeenCalledTimes(2);
  });

  it("does not cache authenticated replay data across cookie identities", async () => {
    const replay = vi.fn(async (_req: CapturedRequest, opts): Promise<ApiReplayResult> => ({
      ok: true, status: 200, data: { owner: opts.cookies },
    }));
    const cache = new ResponseCache({ ttlMs: 1_000, maxEntries: 10 });
    const common: AcquireDeps = {
      replay, responseCache: cache, cacheScope: "tenant-a", extractionSchema: { owner: "string" },
      fetchHtml: vi.fn(async () => "unused"), findApiTemplate: () => ({ request: REQ }),
    };
    const a = await acquireData("https://shop.com/account", "", { ...common, cookies: "sid=a" });
    const b = await acquireData("https://shop.com/account", "", { ...common, cookies: "sid=b" });
    expect(a.data).toEqual({ owner: "sid=a" });
    expect(b.data).toEqual({ owner: "sid=b" });
    expect(replay).toHaveBeenCalledTimes(2);
    expect(cache.size()).toBe(0);
  });

  it("bypasses caching for stored authorization headers", async () => {
    const replay = vi.fn(async (): Promise<ApiReplayResult> => ({ ok: true, status: 200, data: { private: true } }));
    const cache = new ResponseCache({ ttlMs: 1_000, maxEntries: 10 });
    const deps: AcquireDeps = {
      replay, responseCache: cache, cacheScope: "tenant-a", extractionSchema: { private: "boolean" },
      fetchHtml: vi.fn(async () => "unused"),
      findApiTemplate: () => ({ request: { ...REQ, headers: { Authorization: "Bearer stored" } } }),
    };
    await acquireData("https://shop.com/account", "", deps);
    await acquireData("https://shop.com/account", "", deps);
    expect(replay).toHaveBeenCalledTimes(2);
    expect(cache.size()).toBe(0);
  });

  it("bypasses caching for a stored mixed-case Cookie header", async () => {
    const replay = vi.fn(async (): Promise<ApiReplayResult> => ({
      ok: true,
      status: 200,
      data: { private: true },
    }));
    const cache = new ResponseCache({ ttlMs: 1_000, maxEntries: 10 });
    const deps: AcquireDeps = {
      replay,
      responseCache: cache,
      cacheScope: "tenant-a",
      extractionSchema: { private: "boolean" },
      fetchHtml: vi.fn(async () => "unused"),
      findApiTemplate: () => ({ request: { ...REQ, headers: { CoOkIe: "sid=stored" } } }),
    };

    await acquireData("https://shop.com/account", "", deps);
    await acquireData("https://shop.com/account", "", deps);

    expect(replay).toHaveBeenCalledTimes(2);
    expect(cache.size()).toBe(0);
  });

  it("refreshes corrupt cache data and returns non-serializable replay data", async () => {
    const cache = new ResponseCache({ ttlMs: 1_000, maxEntries: 10 });
    const key = apiReplayCacheKey("https://shop.com/p", { scope: "tenant-a", schema: { title: "string" } });
    cache.set(key, "{broken");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const replay = vi.fn(async (): Promise<ApiReplayResult> => ({ ok: true, status: 200, data: circular }));
    const out = await acquireData("https://shop.com/p", "", {
      replay, responseCache: cache, cacheScope: "tenant-a", extractionSchema: { title: "string" },
      fetchHtml: vi.fn(async () => "unused"), findApiTemplate: () => ({ request: REQ }),
    });
    expect(out.data).toBe(circular);
    expect(replay).toHaveBeenCalledOnce();
  });

  it("(b) no template + hydration carrying the needle returns hydration and learns the API", async () => {
    const html = `<html><head><script id="__NEXT_DATA__" type="application/json">{"props":{"sku":"widget-42"}}</script></head><body>hi</body></html>`;
    const fetchHtml = vi.fn(async () => html);
    const learnApi = vi.fn(async () => REQ);
    const storeApiTemplate = vi.fn();
    const deps: AcquireDeps = {
      fetchHtml,
      findApiTemplate: () => null,
      learnApi,
      storeApiTemplate,
    };

    const result = await acquireData("https://www.shop.com/p", "widget-42", deps);

    expect(result.source).toBe("hydration");
    expect(result.embedded?.some((r) => JSON.stringify(r.data).includes("widget-42"))).toBe(true);
    expect(typeof result.markdown).toBe("string");
    expect(result.learned).toBe(true);
    expect(learnApi).toHaveBeenCalledWith("https://www.shop.com/p", "widget-42");
    // host strips leading www., path is the pathname.
    expect(storeApiTemplate).toHaveBeenCalledWith("shop.com", "/p", REQ);
  });

  it("(c) no template + html lacking the data falls to markdown but still learns+stores the API", async () => {
    const html = `<html><body><h1>Nothing structured here</h1></body></html>`;
    const fetchHtml = vi.fn(async () => html);
    const learnApi = vi.fn(async () => REQ);
    const storeApiTemplate = vi.fn();
    const deps: AcquireDeps = {
      fetchHtml,
      findApiTemplate: () => null,
      learnApi,
      storeApiTemplate,
    };

    const result = await acquireData("https://shop.com/p", "widget-42", deps);

    expect(result.source).toBe("markdown");
    expect(typeof result.markdown).toBe("string");
    expect(result.embedded).toEqual([]);
    expect(result.learned).toBe(true);
    expect(storeApiTemplate).toHaveBeenCalledWith("shop.com", "/p", REQ);
  });

  it("(d) every IO throwing still returns a markdown/empty result without throwing", async () => {
    const deps: AcquireDeps = {
      replay: async () => {
        throw new Error("replay boom");
      },
      fetchHtml: async () => {
        throw new Error("fetch boom");
      },
      findApiTemplate: () => {
        throw new Error("registry boom");
      },
      learnApi: async () => {
        throw new Error("learn boom");
      },
      storeApiTemplate: () => {
        throw new Error("store boom");
      },
    };

    const result = await acquireData("https://shop.com/p", "widget-42", deps);

    expect(result.source).toBe("markdown");
    expect(result.markdown).toBe("");
    expect(result.embedded).toEqual([]);
    expect(result.learned).toBe(false);
  });

  it("falls through to hydration when a stored template replays without usable data", async () => {
    const html = `<html><head><script id="__NEXT_DATA__" type="application/json">{"sku":"widget-42"}</script></head><body></body></html>`;
    const replay = vi.fn(async (): Promise<ApiReplayResult> => ({ ok: false, status: 500, data: null }));
    const fetchHtml = vi.fn(async () => html);
    const deps: AcquireDeps = {
      replay,
      fetchHtml,
      findApiTemplate: () => ({ request: REQ }),
    };

    const result = await acquireData("https://shop.com/p", "widget-42", deps);

    expect(replay).toHaveBeenCalled();
    expect(fetchHtml).toHaveBeenCalled();
    expect(result.source).toBe("hydration");
  });

  // W4: this used to assert that ANY embedded record (even `{"a":1}`) made the
  // hydration tier a hit with an empty needle — the "success with irrelevant
  // data" bug. A content-free blob now falls through to the markdown floor.
  it("an empty needle no longer treats a content-free embedded record as a hydration hit", async () => {
    const html = `<html><head><script id="__NEXT_DATA__" type="application/json">{"a":1}</script></head><body></body></html>`;
    const deps: AcquireDeps = {
      fetchHtml: async () => html,
      findApiTemplate: () => null,
      env: {},
    };

    const result = await acquireData("https://shop.com/p", "", deps);

    expect(result.source).toBe("markdown");
  });

  it("HYPERCRAWL_DATA_RELEVANCE=0 restores the old any-record behaviour", async () => {
    const html = `<html><head><script id="__NEXT_DATA__" type="application/json">{"a":1}</script></head><body></body></html>`;
    const result = await acquireData("https://shop.com/p", "", {
      fetchHtml: async () => html,
      env: { HYPERCRAWL_DATA_RELEVANCE: "0" },
    });
    expect(result.source).toBe("hydration");
    expect(result.relevant).toHaveLength(1);
  });
});

const ld = (obj: unknown) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
const page = (head: string) => `<html><head>${head}</head><body><h1>Page</h1></body></html>`;

const BOILERPLATE_HEAD =
  ld({
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Home", item: "https://shop.com/" },
      { "@type": "ListItem", position: 2, name: "Widgets", item: "https://shop.com/widgets" },
    ],
  }) +
  ld({
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: "Shop",
    url: "https://shop.com",
    potentialAction: { "@type": "SearchAction", target: "https://shop.com/s?q={q}", "query-input": "required name=q" },
  }) +
  ld({
    "@context": "https://schema.org",
    "@type": "Organization",
    name: "Shop Inc",
    url: "https://shop.com",
    logo: "https://shop.com/logo.png",
    sameAs: ["https://twitter.com/shop"],
  }) +
  `<script type="application/json">${JSON.stringify({
    locale: "en-US",
    i18n: { cart: "Your cart", checkout: "Check out now", signIn: "Sign in to continue" },
    featureFlags: { newNav: true, betaSearch: false },
    config: { apiBase: "https://api.shop.com", cdn: "https://cdn.shop.com", version: "4.2.1" },
  })}</script>`;

const PRODUCT_LD = {
  "@context": "https://schema.org",
  "@type": "Product",
  name: "Red Widget Deluxe",
  sku: "RW-42",
  offers: { "@type": "Offer", price: 19.99, priceCurrency: "USD" },
};

describe("acquireData — data relevance (W4)", () => {
  it("a boilerplate-only page (breadcrumbs, site/org JSON-LD, i18n/config blob) is NOT a hydration hit", async () => {
    const result = await acquireData("https://shop.com/p", "", {
      fetchHtml: async () => page(BOILERPLATE_HEAD),
      env: {},
    });
    expect(result.source).toBe("markdown");
    expect(result.relevant).toBeUndefined();
  });

  it("a Product JSON-LD next to boilerplate is a hit and only the Product is relevant", async () => {
    const result = await acquireData("https://shop.com/p", "", {
      fetchHtml: async () => page(BOILERPLATE_HEAD + ld(PRODUCT_LD)),
      env: {},
    });
    expect(result.source).toBe("hydration");
    expect(result.relevant).toEqual([{ source: "json-ld", data: PRODUCT_LD }]);
    expect(result.embedded!.length).toBeGreaterThan(1); // diagnostics keep everything
  });

  it("keeps the substantive node out of a mixed @graph", async () => {
    const graph = { "@context": "https://schema.org", "@graph": [{ "@type": "WebSite", name: "Shop", url: "https://shop.com" }, PRODUCT_LD] };
    const recs = selectRelevantRecords([{ source: "json-ld", data: graph }]);
    expect(recs).toEqual([{ source: "json-ld", data: PRODUCT_LD }]);
  });

  it("an ItemList counts only with real items", () => {
    const empty = { "@type": "ItemList", itemListElement: [] };
    const links = { "@type": "ItemList", itemListElement: [{ "@type": "ListItem", position: 1, url: "https://x.com/a" }] };
    const full = {
      "@type": "ItemList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Blue Widget", item: { "@type": "Product", name: "Blue Widget" } },
        { "@type": "ListItem", position: 2, name: "Green Widget", item: { "@type": "Product", name: "Green Widget" } },
      ],
    };
    expect(selectRelevantRecords([{ source: "json-ld", data: empty }])).toEqual([]);
    expect(selectRelevantRecords([{ source: "json-ld", data: links }])).toEqual([]);
    expect(selectRelevantRecords([{ source: "json-ld", data: full }])).toHaveLength(1);
  });

  it("Next.js page props with real content count; i18n-only page props do not", () => {
    const real = {
      props: { pageProps: { job: { title: "Senior Engineer", company: "Acme", salary: 185000, location: "Berlin" } } },
      page: "/jobs/[id]",
      buildId: "abc123",
    };
    const i18nOnly = {
      props: { pageProps: { _nextI18Next: { initialI18nStore: { en: { common: { hello: "Hello there", bye: "Goodbye now" } } } }, locale: "en" } },
      page: "/",
      buildId: "abc123",
    };
    expect(selectRelevantRecords([{ source: "__NEXT_DATA__", data: real }])).toHaveLength(1);
    expect(selectRelevantRecords([{ source: "__NEXT_DATA__", data: i18nOnly }])).toEqual([]);
  });

  it("with a needle, requires it (normalised) in a non-boilerplate record", async () => {
    const result = await acquireData("https://shop.com/p", "red widget deluxe", {
      fetchHtml: async () => page(BOILERPLATE_HEAD + ld(PRODUCT_LD)),
      env: {},
    });
    expect(result.source).toBe("hydration");
    expect(result.relevant).toEqual([{ source: "json-ld", data: PRODUCT_LD }]);

    // A needle found only in boilerplate (the Organization's name) is not a hit.
    const orgOnly = await acquireData("https://shop.com/p", "Shop Inc", {
      fetchHtml: async () => page(BOILERPLATE_HEAD),
      env: {},
    });
    expect(orgOnly.source).toBe("markdown");
  });

  it("matches a needle across HTML entities and case", async () => {
    const product = { "@type": "Product", name: "Caf&eacute; Cr&egrave;me &amp; Co", sku: "CC-1" };
    const result = await acquireData("https://shop.com/p", "CAFÉ CRÈME & CO", {
      fetchHtml: async () => page(ld(product)),
      env: {},
    });
    expect(result.source).toBe("hydration");
  });
});

describe("acquireData — API replay validity (W4)", () => {
  const replayWith = (data: unknown) =>
    vi.fn(async (): Promise<ApiReplayResult> => ({ ok: true, status: 200, data }));
  const productHtml = page(ld(PRODUCT_LD));

  it.each([
    ["GraphQL errors without data", { errors: [{ message: "Not authorised" }] }],
    ["GraphQL errors with null data", { data: null, errors: [{ message: "boom" }] }],
    ["GraphQL errors with all-null fields", { data: { product: null }, errors: [{ message: "boom" }] }],
    ["an empty array", []],
    ["an empty object", {}],
    ["a data envelope with no fields", { data: {} }],
  ])("a 200 carrying %s is a failure and falls through", async (_label, data) => {
    const replay = replayWith(data);
    const fetchHtml = vi.fn(async () => productHtml);
    const result = await acquireData("https://shop.com/p", "", {
      replay, fetchHtml, findApiTemplate: () => ({ request: REQ }), env: {},
    });
    expect(replay).toHaveBeenCalled();
    expect(fetchHtml).toHaveBeenCalled();
    expect(result.source).toBe("hydration");
  });

  it("GraphQL partial data with errors is still a replay hit", async () => {
    const data = { data: { product: { name: "Red Widget" } }, errors: [{ message: "price unavailable" }] };
    const result = await acquireData("https://shop.com/p", "", {
      replay: replayWith(data), fetchHtml: async () => productHtml, findApiTemplate: () => ({ request: REQ }), env: {},
    });
    expect(result).toMatchObject({ source: "api-replay", data });
  });

  it("a replay payload without the needle falls through to the browser tiers", async () => {
    const result = await acquireData("https://shop.com/p", "RW-42", {
      replay: replayWith({ items: [{ sku: "OTHER" }] }),
      fetchHtml: async () => productHtml,
      findApiTemplate: () => ({ request: REQ }),
      env: {},
    });
    expect(result.source).toBe("hydration");
  });

  it("isUsefulReplayPayload: unit cases", () => {
    expect(isUsefulReplayPayload({ items: [1] })).toBe(true);
    expect(isUsefulReplayPayload({ errors: [{ message: "x" }] })).toBe(false);
    expect(isUsefulReplayPayload([])).toBe(false);
    expect(isUsefulReplayPayload({ name: "Caf\u00e9" }, "café")).toBe(true);
    // Nested empty result set: no content anywhere, so not data.
    expect(isUsefulReplayPayload({ data: { search: { items: [], total: 0 } } })).toBe(false);
    // A list with real rows next to an empty facet array is still data.
    expect(isUsefulReplayPayload({ items: [{ title: "Alpine Bivy" }], facets: [] })).toBe(true);
    // Payloads with no array at all are left to the other rules.
    expect(isUsefulReplayPayload({ id: "abc123", ok: true })).toBe(true);
  });
});

describe("learnApiFromCaptured", () => {
  it("reconstructs a CapturedRequest from the matching data response", async () => {
    const captured: CapturedResponse[] = [
      {
        url: "https://api.shop.com/products",
        method: "POST",
        status: 200,
        contentType: "application/json",
        resourceType: "fetch",
        body: { items: ["widget-42"] },
      },
    ];

    const req = await learnApiFromCaptured(captured, "widget-42");

    expect(req).not.toBeNull();
    expect(req?.url).toBe("https://api.shop.com/products");
    expect(req?.method).toBe("POST");
    expect(req?.headers).toEqual({});
  });

  it("returns null when no captured response carries the needle", async () => {
    const captured: CapturedResponse[] = [
      {
        url: "https://api.shop.com/other",
        method: "GET",
        status: 200,
        contentType: "application/json",
        resourceType: "fetch",
        body: { nope: true },
      },
    ];

    expect(await learnApiFromCaptured(captured, "widget-42")).toBeNull();
  });
});
