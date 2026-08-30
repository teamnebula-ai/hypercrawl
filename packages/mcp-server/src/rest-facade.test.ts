/**
 * REST façade — the tenant-aware HTTP surface for non-MCP callers (NEBOS,
 * Trigger.dev). Tests the pure request handler: API-key auth resolves the tenant
 * and every authed operation runs UNDER that tenant (verified via the ambient
 * tenant context), unknown/absent keys fail closed, and health/openapi are open.
 */

import { EventEmitter } from "node:events";
import { describe, it, expect, vi } from "vitest";
import {
  ANALYZE_MAX_RESULT_BYTES,
  ANALYZE_MAX_PROMPT_CHARS,
  handleRest,
  createRestFacade,
  type RestFacadeDeps,
} from "./rest-facade.js";
import { currentTenant } from "./tenant-context.js";

function deps(overrides: Partial<RestFacadeDeps> = {}): RestFacadeDeps {
  const built: RestFacadeDeps = {
    resolveTenant: async (key) =>
      key === "hc_good" ? { tenantId: "acme" } : null,
    crawl: async (url) => ({ url, tenantSeen: currentTenant(), markdown: `# ${url}` }),
    search: async (query) => ({ query, tenantSeen: currentTenant(), results: [] }),
    acquire: async (url) => ({ url, tenantSeen: currentTenant(), data: [{ ok: 1 }], via: "hydration", costUsd: 0, blocked: false }),
    instagramDiscover: async (referenceUrl, opts) => ({
      profile: { username: "someone", tenantSeen: currentTenant(), ...opts },
      candidates: [],
    }),
    openApiSpec: { openapi: "3.1.0", info: { title: "HyperCrawl", version: "1" }, paths: {} },
    ...overrides,
  };
  if (!Object.prototype.hasOwnProperty.call(overrides, "acquirePublicSource")) {
    built.acquirePublicSource = async (url, { needle }) => ({
      url,
      result: await built.acquire(url, { intent: "data", needle }),
    });
  }
  return built;
}

const auth = (key?: string) => (key ? { authorization: `Bearer ${key}` } : {});

describe("handleRest", () => {
  it("serves health without auth", async () => {
    const res = await handleRest({ method: "GET", path: "/v1/health", headers: {}, body: undefined }, deps());
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true });
  });

  it("serves the OpenAPI spec without auth", async () => {
    const res = await handleRest({ method: "GET", path: "/v1/openapi.json", headers: {}, body: undefined }, deps());
    expect(res.status).toBe(200);
    expect((res.json as { openapi: string }).openapi).toBe("3.1.0");
  });

  it("401s an authed route with no key (fail closed)", async () => {
    const res = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: {}, body: { url: "https://x/" } },
      deps()
    );
    expect(res.status).toBe(401);
  });

  it("401s an unknown key", async () => {
    const res = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: auth("hc_bad"), body: { url: "https://x/" } },
      deps()
    );
    expect(res.status).toBe(401);
  });

  it("runs crawl UNDER the resolved tenant on a valid key", async () => {
    const res = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: auth("hc_good"), body: { url: "https://x/" } },
      deps()
    );
    expect(res.status).toBe(200);
    const body = res.json as { url: string; tenantSeen: string; markdown: string };
    expect(body.tenantSeen).toBe("acme"); // the op ran inside the tenant context
    expect(body.markdown).toBe("# https://x/");
  });

  it("runs acquire under the resolved tenant", async () => {
    const res = await handleRest(
      { method: "POST", path: "/v1/acquire", headers: auth("hc_good"), body: { url: "https://x/" } },
      deps()
    );
    expect(res.status).toBe(200);
    expect((res.json as { tenantSeen: string }).tenantSeen).toBe("acme");
  });

  it("400s a crawl with no url", async () => {
    const res = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: auth("hc_good"), body: {} },
      deps()
    );
    expect(res.status).toBe(400);
  });

  it("404s an unknown route", async () => {
    const res = await handleRest(
      { method: "POST", path: "/v1/nope", headers: auth("hc_good"), body: {} },
      deps()
    );
    expect(res.status).toBe(404);
  });

  it("when auth is disabled AND the peer is loopback, runs without a key (local dev)", async () => {
    const res = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: {}, body: { url: "https://x/" }, remoteAddress: "127.0.0.1" },
      deps({ authDisabled: true })
    );
    expect(res.status).toBe(200);
    // No key resolved, no tenant context established — falls back to process default.
    expect((res.json as { tenantSeen?: string }).tenantSeen).toBeUndefined();
  });

  it("does NOT honor authDisabled from a non-loopback peer (still 401 without a key)", async () => {
    const res = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: {}, body: { url: "https://x/" }, remoteAddress: "203.0.113.9" },
      deps({ authDisabled: true })
    );
    expect(res.status).toBe(401);
  });

  it("503s an authed route when no resolver is configured (no DB)", async () => {
    const res = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: auth("hc_good"), body: { url: "https://x/" } },
      deps({ resolveTenant: undefined })
    );
    expect(res.status).toBe(503);
  });

  it("enforces per-route permission scopes (empty = full, scoped = limited)", async () => {
    const scoped = deps({
      resolveTenant: async (k) => (k === "hc_s" ? { tenantId: "acme", permissions: ["search"] } : null),
    });
    const crawl = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: auth("hc_s"), body: { url: "https://x/" } },
      scoped
    );
    expect(crawl.status).toBe(403);
    const search = await handleRest(
      { method: "POST", path: "/v1/search", headers: auth("hc_s"), body: { query: "q" } },
      scoped
    );
    expect(search.status).toBe(200);
  });

  it("does not resolve a tenant for the unauth routes", async () => {
    let called = false;
    const d = deps({ resolveTenant: async () => { called = true; return null; } });
    await handleRest({ method: "GET", path: "/v1/health", headers: auth("hc_good"), body: undefined }, d);
    expect(called).toBe(false);
  });
});

describe("createRestFacade (node adapter)", () => {
  function fakeReq(remoteAddress?: string): EventEmitter & Record<string, unknown> {
    const req = new EventEmitter() as EventEmitter & Record<string, unknown>;
    req.method = "POST";
    req.url = "/v1/crawl";
    req.headers = {};
    req.socket = { remoteAddress };
    req.destroy = vi.fn();
    return req;
  }
  function fakeRes(): { statusCode: number; headersSent: boolean; setHeader: () => void; end: (b: string) => void } {
    return {
      statusCode: 0,
      headersSent: false,
      setHeader() {},
      end(_b: string) { this.headersSent = true; },
    };
  }

  it("caps the request body and 413s BEFORE auth (unauthenticated caller cannot exhaust memory)", () => {
    const handler = createRestFacade(deps(), { maxBodyBytes: 8 });
    const req = fakeReq("203.0.113.9");
    const res = fakeRes();
    handler(req as never, res as never);
    req.emit("data", Buffer.from("0123456789")); // 10 bytes > 8
    expect(res.statusCode).toBe(413);
    expect(req.destroy).toHaveBeenCalled();
  });

  it("dispatches a normal small body through handleRest to a 200 on a valid key", async () => {
    const handler = createRestFacade(deps(), { maxBodyBytes: 1000 });
    const req = fakeReq("127.0.0.1");
    req.headers = { authorization: "Bearer hc_good" };
    const res = fakeRes();
    handler(req as never, res as never);
    req.emit("data", Buffer.from(JSON.stringify({ url: "https://x/" })));
    req.emit("end");
    await new Promise((r) => setTimeout(r, 0)); // let the async end handler resolve
    expect(res.statusCode).toBe(200);
  });
});

describe("POST /v1/instagram/discover", () => {
  const path = "/v1/instagram/discover";

  it("returns the profile and runs inside the caller's tenant", async () => {
    const res = await handleRest(
      { method: "POST", path, headers: auth("hc_good"), body: { referenceUrl: "https://www.instagram.com/someone/" } },
      deps(),
    );
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ profile: { username: "someone", tenantSeen: "acme" }, candidates: [] });
  });

  it("defaults searchTerms to empty, because the first pass is profile-only", async () => {
    // The caller asks for profiles before it has any terms to search with, so
    // an absent searchTerms is the normal case and must not 400.
    const res = await handleRest(
      { method: "POST", path, headers: auth("hc_good"), body: { referenceUrl: "https://www.instagram.com/a/" } },
      deps(),
    );
    expect(res.status).toBe(200);
    expect((res.json as { profile: { searchTerms: string[] } }).profile.searchTerms).toEqual([]);
  });

  it("caps limit, because each candidate costs a proxied page load", async () => {
    const res = await handleRest(
      { method: "POST", path, headers: auth("hc_good"), body: { referenceUrl: "https://www.instagram.com/a/", limit: 10_000 } },
      deps(),
    );
    expect((res.json as { profile: { limit: number } }).profile.limit).toBe(100);
  });

  it("rejects a missing or non-string referenceUrl", async () => {
    for (const body of [{}, { referenceUrl: 42 }, { referenceUrl: "" }]) {
      const res = await handleRest({ method: "POST", path, headers: auth("hc_good"), body }, deps());
      expect(res.status).toBe(400);
    }
  });

  it("rejects searchTerms that is not an array, and a non-positive limit", async () => {
    const bad = await handleRest(
      { method: "POST", path, headers: auth("hc_good"), body: { referenceUrl: "https://www.instagram.com/a/", searchTerms: "travel" } },
      deps(),
    );
    expect(bad.status).toBe(400);
    const zero = await handleRest(
      { method: "POST", path, headers: auth("hc_good"), body: { referenceUrl: "https://www.instagram.com/a/", limit: 0 } },
      deps(),
    );
    expect(zero.status).toBe(400);
  });

  it("requires a key, like every other authed route", async () => {
    const res = await handleRest({ method: "POST", path, headers: {}, body: { referenceUrl: "https://www.instagram.com/a/" } }, deps());
    expect(res.status).toBe(401);
  });

  it("is scoped separately from crawl, because it spends proxy budget", async () => {
    // A key allowed only to crawl must not be able to drive a browser through
    // a paid residential proxy.
    const scoped = deps({ resolveTenant: async () => ({ tenantId: "acme", permissions: ["crawl"] }) });
    const res = await handleRest(
      { method: "POST", path, headers: auth("hc_good"), body: { referenceUrl: "https://www.instagram.com/a/" } },
      scoped,
    );
    expect(res.status).toBe(403);
  });
});

describe("GET /v1/accounts", () => {
  const authed = {
    resolveTenant: async () => ({ tenantId: "t1" }),
    openApiSpec: {},
  };

  it("is authed and scoped, not an open route", async () => {
    // It enumerates which accounts a tenant can act as. It briefly sat beside
    // /v1/health in the open section; only a compiler error stopped that
    // shipping.
    const out = await handleRest(
      { method: "GET", path: "/v1/accounts", headers: {}, body: undefined },
      { ...authed, accounts: async () => ({ platforms: [] }) } as never,
    );
    expect(out.status).toBe(401);
  });

  it("refuses a key without the accounts scope", async () => {
    const out = await handleRest(
      {
        method: "GET",
        path: "/v1/accounts",
        headers: { authorization: "Bearer k" },
        body: undefined,
      },
      {
        openApiSpec: {},
        resolveTenant: async () => ({ tenantId: "t1", permissions: ["crawl"] }),
        accounts: async () => ({ platforms: [] }),
      } as never,
    );
    expect(out.status).toBe(403);
  });

  it("returns the pool for a scoped key", async () => {
    const out = await handleRest(
      {
        method: "GET",
        path: "/v1/accounts",
        headers: { authorization: "Bearer k" },
        body: undefined,
      },
      {
        openApiSpec: {},
        resolveTenant: async () => ({ tenantId: "t1", permissions: ["accounts"] }),
        accounts: async () => ({ platforms: [], authenticatedCaptureAvailable: false }),
      } as never,
    );
    expect(out.status).toBe(200);
    expect((out.json as { authenticatedCaptureAvailable: boolean }).authenticatedCaptureAvailable).toBe(false);
  });

  it("answers 503 rather than pretending the pool is empty when it is unwired", async () => {
    // An empty pool and an absent registry are different facts, and a caller
    // deciding whether to prompt for a login must not confuse them.
    const out = await handleRest(
      {
        method: "GET",
        path: "/v1/accounts",
        headers: { authorization: "Bearer k" },
        body: undefined,
      },
      { openApiSpec: {}, resolveTenant: async () => ({ tenantId: "t1" }) } as never,
    );
    expect(out.status).toBe(503);
  });
});

describe("POST /v1/accounts (enroll from a caller-supplied session)", () => {
  const scoped = {
    openApiSpec: {},
    resolveTenant: async () => ({ tenantId: "t1", permissions: ["accounts"] }),
  };
  const goodBody = {
    platform: "instagram",
    label: "connected-1",
    storageState: { cookies: [{ name: "sessionid", value: "SECRET_SESSION" }], origins: [] },
    proxy: "http://user:pass@exit.example:8000",
  };

  it("enrolls and NEVER echoes the session back", async () => {
    let captured: unknown;
    const out = await handleRest(
      { method: "POST", path: "/v1/accounts", headers: { authorization: "Bearer k" }, body: goodBody },
      { ...scoped, enrollAccount: async (i: unknown) => { captured = i; } } as never,
    );
    expect(out.status).toBe(200);
    // The enroll happened with the real session...
    expect((captured as { storageState: { cookies: unknown[] } }).storageState.cookies).toHaveLength(1);
    // ...but the RESPONSE carries only what was enrolled, never the credential.
    const serialized = JSON.stringify(out.json);
    expect(serialized).not.toContain("SECRET_SESSION");
    expect(serialized).not.toContain("sessionid");
    expect(out.json).toEqual({ enrolled: { platform: "instagram", label: "connected-1" } });
  });

  it("refuses a key without the accounts scope", async () => {
    const out = await handleRest(
      { method: "POST", path: "/v1/accounts", headers: { authorization: "Bearer k" }, body: goodBody },
      {
        openApiSpec: {},
        resolveTenant: async () => ({ tenantId: "t1", permissions: ["crawl"] }),
        enrollAccount: async () => {},
      } as never,
    );
    expect(out.status).toBe(403);
  });

  it("rejects a body with no valid storageState", async () => {
    const out = await handleRest(
      {
        method: "POST",
        path: "/v1/accounts",
        headers: { authorization: "Bearer k" },
        body: { platform: "instagram", label: "x", storageState: { cookies: "not-an-array" } },
      },
      { ...scoped, enrollAccount: async () => {} } as never,
    );
    expect(out.status).toBe(400);
  });

  it("requires platform and label", async () => {
    const out = await handleRest(
      {
        method: "POST",
        path: "/v1/accounts",
        headers: { authorization: "Bearer k" },
        body: { storageState: { cookies: [], origins: [] } },
      },
      { ...scoped, enrollAccount: async () => {} } as never,
    );
    expect(out.status).toBe(400);
  });

  it("answers 503 when no registry is wired", async () => {
    const out = await handleRest(
      { method: "POST", path: "/v1/accounts", headers: { authorization: "Bearer k" }, body: goodBody },
      scoped as never,
    );
    expect(out.status).toBe(503);
  });
});

describe("DELETE /v1/accounts", () => {
  const scoped = {
    openApiSpec: {},
    resolveTenant: async () => ({ tenantId: "t1", permissions: ["accounts"] }),
  };

  it("removes an account", async () => {
    const out = await handleRest(
      {
        method: "DELETE",
        path: "/v1/accounts",
        headers: { authorization: "Bearer k" },
        body: { platform: "instagram", label: "connected-1" },
      },
      { ...scoped, deleteAccount: async () => 1 } as never,
    );
    expect(out.status).toBe(200);
  });

  it("is 404 when the account does not exist", async () => {
    const out = await handleRest(
      {
        method: "DELETE",
        path: "/v1/accounts",
        headers: { authorization: "Bearer k" },
        body: { platform: "instagram", label: "gone" },
      },
      { ...scoped, deleteAccount: async () => 0 } as never,
    );
    expect(out.status).toBe(404);
  });
});

describe("POST /v1/analyze", () => {
  const analyzeDeps = () => {
    const search = vi.fn(async () => ({
      query: "widget",
      provider: "searxng",
      results: [
        { url: "https://one.test/product", title: "One" },
        { url: "https://two.test/product", title: "Two" },
      ],
    }));
    const acquire = vi.fn(async (url: string, opts: { intent?: string; needle?: string }) => ({
      url,
      data: { title: url.includes("one") ? "One" : "Two" },
      via: "api-replay",
      opts,
    }));
    return { search, acquire };
  };

  it("fails closed when the DNS-pinned source adapter is unavailable", async () => {
    const acquire = vi.fn(async () => ({ data: { unsafe: true } }));
    const res = await handleRest(
      {
        method: "POST",
        path: "/v1/analyze",
        headers: auth("hc_good"),
        body: { prompt: "widget", sources: ["https://one.test/product"] },
      },
      deps({ acquire, acquirePublicSource: undefined }),
    );
    expect(res).toEqual({ status: 503, json: { error: "safe source acquisition unavailable" } });
    expect(acquire).not.toHaveBeenCalled();
  });

  it("reads the real search response shape and acquires bounded sources", async () => {
    const { search, acquire } = analyzeDeps();
    const res = await handleRest(
      {
        method: "POST",
        path: "/v1/analyze",
        headers: auth("hc_good"),
        body: { prompt: "widget", maxResults: 1 },
      },
      deps({ search, acquire }),
    );
    expect(res.status).toBe(200);
    expect(search).toHaveBeenCalledWith("widget", {});
    expect(acquire).toHaveBeenCalledWith("https://one.test/product", {
      intent: "data",
      needle: "widget",
    });
    expect(res.json).toMatchObject({
      prompt: "widget",
      format: "json",
      sourcesChecked: 1,
      sources: ["https://one.test/product"],
      output: [{ url: "https://one.test/product" }],
    });
  });

  it("bounds source discovery and passes the disconnect signal into search", async () => {
    const controller = new AbortController();
    const permitCalls = vi.fn();
    const withAnalyzePermit = async <T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
      permitCalls(signal);
      expect(signal).toBe(controller.signal);
      return task();
    };
    const search = vi.fn(async (_query: string, opts: { signal?: AbortSignal }) => {
      expect(opts.signal).toBe(controller.signal);
      return { results: [{ url: "https://one.test/product" }] };
    });
    const acquirePublicSource = vi.fn(async (url: string) => ({ url, result: { ok: true } }));

    const res = await handleRest(
      {
        method: "POST",
        path: "/v1/analyze",
        headers: auth("hc_good"),
        body: { prompt: "widget" },
        signal: controller.signal,
      },
      deps({ search, acquirePublicSource, withAnalyzePermit }),
    );

    expect(res.status).toBe(200);
    expect(permitCalls).toHaveBeenCalledTimes(2);
  });

  it("uses caller sources without searching and formats a table", async () => {
    const { search, acquire } = analyzeDeps();
    const res = await handleRest(
      {
        method: "POST",
        path: "/v1/analyze",
        headers: auth("hc_good"),
        body: { prompt: "widget", sources: ["https://one.test/product"], format: "table" },
      },
      deps({ search, acquire }),
    );
    expect(res.status).toBe(200);
    expect(search).not.toHaveBeenCalled();
    expect((res.json as { output: string }).output).toContain("| Source | Result |");
  });

  it("rejects unsafe source URLs, invalid formats, and out-of-range limits", async () => {
    const { search, acquire } = analyzeDeps();
    const d = deps({ search, acquire });
    for (const body of [
      { prompt: "widget", sources: ["file:///etc/passwd"] },
      { prompt: "widget", format: "csv" },
      { prompt: "widget", maxResults: 11 },
    ]) {
      const res = await handleRest(
        { method: "POST", path: "/v1/analyze", headers: auth("hc_good"), body },
        d,
      );
      expect(res.status).toBe(400);
    }
  });

  it("returns 404 when search yields no usable URL", async () => {
    const res = await handleRest(
      {
        method: "POST",
        path: "/v1/analyze",
        headers: auth("hc_good"),
        body: { prompt: "nothing" },
      },
      deps({ search: async () => ({ query: "nothing", provider: "x", results: [] }) }),
    );
    expect(res.status).toBe(404);
  });

  it("uses the DNS-pinned acquisition seam", async () => {
    const acquirePublicSource = vi.fn(async () => ({
      url: "https://public.test/final",
      result: { data: { title: "safe" } },
    }));
    const res = await handleRest(
      {
        method: "POST",
        path: "/v1/analyze",
        headers: auth("hc_good"),
        body: { prompt: "title", sources: ["https://public.test/start"] },
      },
      deps({ acquirePublicSource }),
    );
    expect(res.status).toBe(200);
    expect(acquirePublicSource).toHaveBeenCalledWith("https://public.test/start", { needle: "title" });
    expect((res.json as { sources: string[] }).sources).toEqual(["https://public.test/final"]);
  });

  it("enforces the analyze permission scope", async () => {
    const { search, acquire } = analyzeDeps();
    const resolveTenant = async (key: string) =>
      key === "hc_analyze"
        ? { tenantId: "acme", permissions: ["analyze"] }
        : { tenantId: "acme", permissions: ["search"] };
    const denied = await handleRest(
      { method: "POST", path: "/v1/analyze", headers: auth("hc_search"), body: { prompt: "widget" } },
      deps({ resolveTenant, search, acquire }),
    );
    const allowed = await handleRest(
      { method: "POST", path: "/v1/analyze", headers: auth("hc_analyze"), body: { prompt: "widget" } },
      deps({ resolveTenant, search, acquire }),
    );
    expect(denied.status).toBe(403);
    expect(allowed.status).toBe(200);
  });

  it.each([
    { prompt: "" },
    { prompt: "   " },
    { prompt: "widget", sources: "https://one.test" },
    { prompt: "widget", maxResults: 0 },
    { prompt: "widget", maxResults: 1.5 },
    { prompt: "x".repeat(ANALYZE_MAX_PROMPT_CHARS + 1) },
  ])("rejects malformed analyze body %#", async (body) => {
    const res = await handleRest(
      { method: "POST", path: "/v1/analyze", headers: auth("hc_good"), body },
      deps(),
    );
    expect(res.status).toBe(400);
  });

  it("deduplicates search URLs and ignores malformed rows", async () => {
    const acquire = vi.fn(async (url: string) => ({ url }));
    const search = vi.fn(async () => ({
      query: "widget",
      provider: "test",
      results: [
        { url: "https://one.test/product" },
        { url: "https://one.test/product" },
        { url: "file:///etc/passwd" },
        { title: "missing URL" },
      ],
    }));
    const res = await handleRest(
      { method: "POST", path: "/v1/analyze", headers: auth("hc_good"), body: { prompt: "widget" } },
      deps({ search, acquire }),
    );
    expect(res.status).toBe(200);
    expect(acquire).toHaveBeenCalledOnce();
  });

  it("renders markdown fields and JSON fallbacks", async () => {
    const acquire = vi
      .fn()
      .mockResolvedValueOnce({ markdown: "# Product" })
      .mockResolvedValueOnce({ data: { title: "Widget" } });
    const res = await handleRest(
      {
        method: "POST", path: "/v1/analyze", headers: auth("hc_good"),
        body: { prompt: "widget", sources: ["https://one.test/", "https://two.test/"], format: "markdown" },
      },
      deps({ acquire }),
    );
    const output = (res.json as { output: string }).output;
    expect(output).toContain("# Product");
    expect(output).toContain('"title": "Widget"');
  });

  it("escapes table pipes and newlines", async () => {
    const res = await handleRest(
      {
        method: "POST", path: "/v1/analyze", headers: auth("hc_good"),
        body: { prompt: "widget", sources: ["https://one.test/"], format: "table" },
      },
      deps({ acquire: async () => ({ value: "a|b\nc" }) }),
    );
    expect((res.json as { output: string }).output).toContain("a\\|b\\nc");
  });

  it("caps acquisition concurrency at three and preserves source order", async () => {
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const acquire = vi.fn(async (url: string) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return { url };
    });
    const sources = Array.from({ length: 5 }, (_, i) => `https://${i}.test/`);
    const pending = handleRest(
      { method: "POST", path: "/v1/analyze", headers: auth("hc_good"), body: { prompt: "x", sources } },
      deps({ acquire }),
    );
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(3));
    releases.splice(0).forEach((release) => release());
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(5));
    releases.splice(0).forEach((release) => release());
    const res = await pending;
    expect(peak).toBe(3);
    expect((res.json as { sources: string[] }).sources).toEqual(sources);
  });

  it("shares the three-work cap across simultaneous analyze requests", async () => {
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const acquire = vi.fn(async (url: string) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return { url };
    });
    const makeRequest = (prefix: string) => handleRest(
      {
        method: "POST",
        path: "/v1/analyze",
        headers: auth("hc_good"),
        body: { prompt: "x", sources: Array.from({ length: 3 }, (_, i) => `https://${prefix}-${i}.test/`) },
      },
      deps({ acquire }),
    );

    const pending = Promise.all([makeRequest("a"), makeRequest("b")]);
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(3));
    releases.splice(0).forEach((release) => release());
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(6));
    releases.splice(0).forEach((release) => release());
    await pending;
    expect(peak).toBe(3);
  });

  it("stops scheduling analyze sources after the request is aborted", async () => {
    const controller = new AbortController();
    const acquirePublicSource = vi.fn(async (
      url: string,
      opts: { signal?: AbortSignal },
    ) => new Promise<{ url: string; result: unknown }>((_resolve, reject) => {
      opts.signal?.addEventListener(
        "abort",
        () => reject(opts.signal?.reason ?? new Error("aborted")),
        { once: true },
      );
    }));
    const sources = Array.from({ length: 10 }, (_, index) => `https://${index}.test/`);
    const pending = handleRest(
      {
        method: "POST",
        path: "/v1/analyze",
        headers: auth("hc_good"),
        body: { prompt: "x", sources },
        signal: controller.signal,
      },
      deps({ acquirePublicSource }),
    );

    await vi.waitFor(() => expect(acquirePublicSource).toHaveBeenCalledTimes(3));
    controller.abort(new Error("client disconnected"));
    await expect(pending).rejects.toThrow("client disconnected");
    expect(acquirePublicSource).toHaveBeenCalledTimes(3);
  });

  it("returns successful sources plus explicit per-source failures", async () => {
    const acquire = vi.fn(async (url: string) => {
      if (url.includes("bad")) throw new Error("upstream timeout");
      return { data: { title: "ok" } };
    });
    const res = await handleRest(
      {
        method: "POST",
        path: "/v1/analyze",
        headers: auth("hc_good"),
        body: { prompt: "x", sources: ["https://good.test/", "https://bad.test/"] },
      },
      deps({ acquire }),
    );
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      sourcesSucceeded: 1,
      sourcesFailed: 1,
      failures: [{ url: "https://bad.test/", ok: false, error: "source acquisition failed" }],
    });
  });

  it("bounds aggregate retained analyze output", async () => {
    const acquirePublicSource = vi.fn(async (url: string) => ({
      url,
      result: { body: "x".repeat(ANALYZE_MAX_RESULT_BYTES) },
    }));
    const res = await handleRest(
      {
        method: "POST",
        path: "/v1/analyze",
        headers: auth("hc_good"),
        body: { prompt: "x", sources: ["https://large.test/"] },
      },
      deps({ acquirePublicSource }),
    );

    expect(res.status).toBe(502);
    expect(res.json).toMatchObject({
      error: "all source acquisitions failed",
      failures: [{ url: "https://large.test/", error: "source acquisition failed" }],
    });
  });

  it("releases the process-wide analyze permit when a source rejects", async () => {
    const starts: string[] = [];
    const sources = Array.from({ length: 4 }, (_, index) => `https://${index}.test/`);
    const acquirePublicSource = vi.fn(async (url: string) => {
      starts.push(url);
      if (url === sources[0]) throw new Error("failed");
      return { url, result: { ok: true } };
    });
    const res = await handleRest(
      { method: "POST", path: "/v1/analyze", headers: auth("hc_good"), body: { prompt: "x", sources } },
      deps({ acquirePublicSource }),
    );

    expect(res.status).toBe(200);
    expect(starts).toEqual(sources);
    expect(res.json).toMatchObject({ sourcesChecked: 4, sourcesSucceeded: 3, sourcesFailed: 1 });
  });

  it("returns 502 with source details when every acquisition fails", async () => {
    const res = await handleRest(
      {
        method: "POST",
        path: "/v1/analyze",
        headers: auth("hc_good"),
        body: { prompt: "x", sources: ["https://bad.test/"] },
      },
      deps({ acquire: async () => { throw new Error("blocked"); } }),
    );
    expect(res).toEqual({
      status: 502,
      json: {
        error: "all source acquisitions failed",
        failures: [{ url: "https://bad.test/", ok: false, error: "source acquisition failed" }],
      },
    });
  });
});
