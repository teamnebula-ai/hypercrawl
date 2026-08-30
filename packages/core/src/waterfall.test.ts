import { describe, it, expect, vi } from "vitest";
import { acquireData, learnApiFromCaptured } from "./waterfall.js";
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

  it("treats empty needle as 'any embedded record present' for the hydration tier", async () => {
    const html = `<html><head><script id="__NEXT_DATA__" type="application/json">{"a":1}</script></head><body></body></html>`;
    const deps: AcquireDeps = {
      fetchHtml: async () => html,
      findApiTemplate: () => null,
    };

    const result = await acquireData("https://shop.com/p", "", deps);

    expect(result.source).toBe("hydration");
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
