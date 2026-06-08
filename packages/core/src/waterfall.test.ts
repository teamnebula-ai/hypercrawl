import { describe, it, expect, vi } from "vitest";
import { acquireData, learnApiFromCaptured } from "./waterfall.js";
import type { AcquireDeps } from "./waterfall.js";
import type { CapturedRequest } from "./api-replay.js";
import type { ApiReplayResult } from "./api-replay.js";
import type { CapturedResponse } from "./network.js";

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
