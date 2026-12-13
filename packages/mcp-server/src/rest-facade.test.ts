/**
 * REST façade — the tenant-aware HTTP surface for non-MCP callers (agent platforms,
 * Trigger.dev). Tests the pure request handler: API-key auth resolves the tenant
 * and every authed operation runs UNDER that tenant (verified via the ambient
 * tenant context), unknown/absent keys fail closed, and health/openapi are open.
 */

import { EventEmitter } from "node:events";
import { describe, it, expect, vi } from "vitest";
import { handleRest, createRestFacade, isJsonContentType, type RestFacadeDeps } from "./rest-facade.js";
import { currentTenant } from "./tenant-context.js";
import { SearchFailure, SearchMeasurement } from "./search-measurement.js";
import { InstagramReadError } from "./instagram-discovery.js";

function deps(overrides: Partial<RestFacadeDeps> = {}): RestFacadeDeps {
  return {
    resolveTenant: async (key) =>
      key === "hc_good" ? { tenantId: "acme" } : null,
    crawl: async (url) => ({ url, tenantSeen: currentTenant(), markdown: `# ${url}` }),
    search: async (query) => ({ query, tenantSeen: currentTenant(), results: [] }),
    acquire: async (url) => ({ url, tenantSeen: currentTenant(), data: [{ ok: 1 }], via: "hydration", costUsd: 0, blocked: false }),
    instagramDiscover: async (referenceUrl, opts) => ({
      profile: { username: "someone", tenantSeen: currentTenant(), ...opts },
      candidates: [],
      authenticated: true,
    }),
    openApiSpec: { openapi: "3.1.0", info: { title: "HyperCrawl", version: "1" }, paths: {} },
    ...overrides,
  };
}

const auth = (key?: string) => (key ? { authorization: `Bearer ${key}` } : {});

describe("handleRest", () => {
  it("forwards the request abort signal into expensive work", async () => {
    const controller = new AbortController();
    let received: AbortSignal | undefined;
    const res = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: auth("hc_good"), body: { url: "https://example.com" }, signal: controller.signal },
      deps({ crawl: async (_url, opts) => { received = opts.signal; return { ok: true }; } }),
    );
    expect(res.status).toBe(200);
    expect(received).toBe(controller.signal);
  });

  it("forwards waitUntil into crawl (#230 SPA shells)", async () => {
    let received: { waitUntil?: string } | undefined;
    const res = await handleRest(
      {
        method: "POST",
        path: "/v1/crawl",
        headers: auth("hc_good"),
        body: { url: "https://prospeo.io/pricing", waitUntil: "load" },
      },
      deps({
        crawl: async (_url, opts) => {
          received = opts;
          return { ok: true };
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(received?.waitUntil).toBe("load");
  });

  it("raises a short budgetMs to 45s and keeps a longer one", async () => {
    const seen: Array<number | null | undefined> = [];
    const crawl = async (_url: string, opts: { budgetMs?: number | null }) => {
      seen.push(opts.budgetMs);
      return { ok: true };
    };
    const short = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: auth("hc_good"), body: { url: "https://example.com", budgetMs: 15_000 } },
      deps({ crawl }),
    );
    const long = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: auth("hc_good"), body: { url: "https://example.com", budgetMs: 120_000 } },
      deps({ crawl }),
    );
    const none = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: auth("hc_good"), body: { url: "https://example.com" } },
      deps({ crawl }),
    );
    expect(short.status).toBe(200);
    expect(long.status).toBe(200);
    expect(none.status).toBe(200);
    expect(seen).toEqual([45_000, 120_000, null]);
  });

  it("rejects a non-positive budgetMs", async () => {
    const res = await handleRest(
      {
        method: "POST",
        path: "/v1/crawl",
        headers: auth("hc_good"),
        body: { url: "https://example.com", budgetMs: 0 },
      },
      deps(),
    );
    expect(res.status).toBe(400);
  });

  it("rejects invalid waitUntil on /v1/crawl", async () => {
    const res = await handleRest(
      {
        method: "POST",
        path: "/v1/crawl",
        headers: auth("hc_good"),
        body: { url: "https://example.com", waitUntil: "ready" },
      },
      deps(),
    );
    expect(res.status).toBe(400);
  });

  it("serves health without auth", async () => {
    const res = await handleRest(
      { method: "GET", path: "/v1/health", headers: {}, body: undefined },
      deps({ health: async () => ({ ok: true, status: "ok", checks: { egress: { status: "ok" } } }) }),
    );
    expect(res.status).toBe(200);
    expect((res.json as { status: string }).status).toBe("ok");
  });

  it("serves liveness as a constant, separately from readiness", async () => {
    // /v1/healthz answers the question it can actually answer — "is this process
    // up" — so a load balancer keeps a cheap probe that never touches the proxy.
    const res = await handleRest(
      { method: "GET", path: "/v1/healthz", headers: {}, body: undefined },
      deps({ health: async () => { throw new Error("readiness must not be consulted"); } }),
    );
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, status: "alive" });
  });

  it("503s readiness when a critical subsystem is down", async () => {
    // THE BUG THIS ENDPOINT EXISTS FOR. On 2026-09-10 the egress proxy rejected
    // every CONNECT with a 407, every browser fetch hung to its 30s timeout, and
    // search/crawl/acquire were all dead — while /v1/health answered {"ok":true}.
    const res = await handleRest(
      { method: "GET", path: "/v1/health", headers: {}, body: undefined },
      deps({
        health: async () => ({
          ok: false,
          status: "down",
          checks: { egress: { status: "down", detail: "egress proxy 203.0.113.34:12323 rejected our credentials (407)" } },
        }),
      }),
    );
    expect(res.status).toBe(503);
    expect((res.json as { checks: Record<string, { detail: string }> }).checks.egress!.detail).toContain("407");
  });

  it("says 'unknown' rather than 'ok' when nothing wired a reporter", async () => {
    // Not being asked to check is not the same claim as having checked.
    const res = await handleRest({ method: "GET", path: "/v1/health", headers: {}, body: undefined }, deps());
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, status: "unknown", checks: {}, detail: "no readiness checks wired" });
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

  it("validates and forwards the bounded REST search result count", async () => {
    let seen: { provider?: string; maxResults?: number; context?: string } | undefined;
    const search: RestFacadeDeps["search"] = async (_query, opts) => {
      seen = opts;
      return { results: [] };
    };
    const scoped = deps({ search });
    const explicit = await handleRest(
      { method: "POST", path: "/v1/search", headers: auth("hc_good"), body: { query: "coffee", provider: "bing", maxResults: 3, context: "a bounded task hint" } },
      scoped,
    );
    expect(explicit.status).toBe(200);
    expect(seen).toMatchObject({ provider: "bing", maxResults: 3, context: "a bounded task hint" });

    const defaulted = await handleRest(
      { method: "POST", path: "/v1/search", headers: auth("hc_good"), body: { query: "coffee" } },
      scoped,
    );
    expect(defaulted.status).toBe(200);
    expect(seen?.maxResults).toBe(5);

    for (const maxResults of [0, -1, 1.5, 21, "5", null]) {
      const bad = await handleRest(
        { method: "POST", path: "/v1/search", headers: auth("hc_good"), body: { query: "coffee", maxResults } },
        scoped,
      );
      expect(bad.status, `maxResults=${String(maxResults)}`).toBe(400);
    }
    for (const context of [123, "x".repeat(2001)]) {
      const bad = await handleRest(
        { method: "POST", path: "/v1/search", headers: auth("hc_good"), body: { query: "coffee", context } },
        scoped,
      );
      expect(bad.status, `context=${String(context).slice(0, 12)}`).toBe(400);
    }
    expect((await handleRest(
      { method: "POST", path: "/v1/search", headers: auth("hc_good"), body: { query: "   " } },
      scoped,
    )).status).toBe(400);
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
    req.headers = { authorization: "Bearer hc_good", "content-type": "application/json" };
    const res = fakeRes();
    const done = handler(req as never, res as never);
    req.emit("data", Buffer.from(JSON.stringify({ url: "https://x/" })));
    req.emit("end");
    await done; // the egress check may resolve DNS before dispatch
    expect(res.statusCode).toBe(200);
  });

  it.each([undefined, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"])(
    "refuses a POST body with Content-Type %s (CSRF simple request) with 415", async (type) => {
      const crawl = vi.fn(async () => ({}));
      const handler = createRestFacade(deps({ crawl }), { maxBodyBytes: 1000 });
      const req = fakeReq("127.0.0.1");
      req.headers = { authorization: "Bearer hc_good", ...(type ? { "content-type": type } : {}) };
      const res = fakeRes();
      const done = handler(req as never, res as never);
      req.emit("data", Buffer.from(JSON.stringify({ url: "https://example.com/" })));
      req.emit("end");
      await done;
      expect(res.statusCode).toBe(415);
      expect(crawl).not.toHaveBeenCalled();
    });

  it("accepts application/json with parameters and +json types", () => {
    expect(isJsonContentType("application/json; charset=utf-8")).toBe(true);
    expect(isJsonContentType("application/merge-patch+json")).toBe(true);
    expect(isJsonContentType("text/json")).toBe(false);
  });

  it("returns a typed unavailable response for exhausted search without exposing provider internals", async () => {
    const receipt = new SearchMeasurement();
    receipt.attempt("bing", "off_topic", undefined, 10, 0);
    const handler = createRestFacade(deps({ search: async () => {
      throw new SearchFailure("private-query https://secret.test upstream failure", receipt.snapshot());
    } }));
    const req = fakeReq("127.0.0.1");
    req.url = "/v1/search";
    req.headers = { ...auth("hc_good"), "content-type": "application/json" };
    const res = fakeRes();
    const end = vi.spyOn(res, "end");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const done = handler(req as never, res as never);
      req.emit("data", Buffer.from(JSON.stringify({ query: "private-query" })));
      req.emit("end");
      await done;
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(end.mock.calls[0]![0])).toMatchObject({
        code: "SEARCH_UNAVAILABLE", blocked: true,
        providerAttempts: [{ provider: "bing", outcome: "off_topic", acceptedCount: 0 }],
      });
      expect(end.mock.calls[0]![0]).not.toMatch(/private-query|secret\.test/);
    } finally { log.mockRestore(); }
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

  it("answers 502 with a code when the profile cannot be read, not a 500", async () => {
    const res = await handleRest(
      { method: "POST", path, headers: auth("hc_good"), body: { referenceUrl: "https://www.instagram.com/a/" } },
      deps({ instagramDiscover: async () => { throw new InstagramReadError("TIMEOUT", true, "instagram profile could not be read (TIMEOUT)"); } }),
    );
    expect(res.status).toBe(502);
    expect(res.json).toEqual({ error: "instagram profile could not be read (TIMEOUT)", code: "TIMEOUT", retryable: true });
  });

  it("passes the authenticated flag through, so a logged-out read is visible", async () => {
    const res = await handleRest(
      { method: "POST", path, headers: auth("hc_good"), body: { referenceUrl: "https://www.instagram.com/a/" } },
      deps({ instagramDiscover: async () => ({ profile: { username: "a" }, candidates: [], authenticated: false }) }),
    );
    expect(res.json).toMatchObject({ authenticated: false });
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

describe("API key header precedence", () => {
  const deps = {
    resolveTenant: async (key: string) =>
      key === "good-key" ? { tenantId: "t1" } : null,
    crawl: async () => ({ ok: true }),
    search: async () => ({ ok: true }),
    acquire: async () => ({ ok: true }),
    openApiSpec: {},
  } as unknown as Parameters<typeof handleRest>[1];

  const req = (headers: Record<string, string | undefined>) => ({
    method: "POST",
    path: "/v1/crawl",
    headers,
    body: { url: "https://example.com" },
    remoteAddress: "10.0.0.1",
  });

  it("accepts the key in x-api-key", async () => {
    const res = await handleRest(req({ "x-api-key": "good-key" }), deps);
    expect(res.status).toBe(200);
  });

  it("still accepts authorization: Bearer, for direct callers", async () => {
    const res = await handleRest(req({ authorization: "Bearer good-key" }), deps);
    expect(res.status).toBe(200);
  });

  it("prefers x-api-key when authorization belongs to a fronting proxy", async () => {
    // Cloud Run with IAM puts its own identity token in authorization. Reading
    // that as the API key is what makes the two layers mutually exclusive.
    const res = await handleRest(
      req({ authorization: "Bearer gcp-identity-token", "x-api-key": "good-key" }),
      deps,
    );
    expect(res.status).toBe(200);
  });

  it("rejects a bad key in x-api-key rather than falling back to authorization", async () => {
    const res = await handleRest(
      req({ authorization: "Bearer good-key", "x-api-key": "wrong" }),
      deps,
    );
    expect(res.status).toBe(401);
  });
});

describe("/v1/sessions (the Collector extension's push target)", () => {
  const cookie = { name: "li_at", value: "secret-token", domain: ".linkedin.com", path: "/" };
  const sessionsDep = () => {
    const seen: Array<{ tenant: string | undefined; domain: string; count: number }> = [];
    return {
      seen,
      sessions: {
        save: async (domain: string, cookies: unknown[]) => {
          seen.push({ tenant: currentTenant(), domain, count: cookies.length });
          return { domain, cookieCount: cookies.length, droppedOversized: [] };
        },
        list: async () => [{ domain: "linkedin.com", cookieCount: 1, savedAt: "2026-09-26T00:00:00.000Z" }],
        remove: async (domain: string) => (domain === "linkedin.com" ? 1 : 0),
      },
    };
  };
  const post = (body: unknown, key = "hc_good") => ({
    method: "POST",
    path: "/v1/sessions",
    headers: auth(key),
    body,
  });

  it("stores the pushed cookies under the API key's tenant and never echoes them", async () => {
    const d = sessionsDep();
    const res = await handleRest(post({ domain: "www.example.com", cookies: [{ ...cookie, domain: ".example.com" }] }), deps({ sessions: d.sessions }));
    expect(res.status).toBe(200);
    expect(d.seen).toEqual([{ tenant: "acme", domain: "www.example.com", count: 1 }]);
    expect(JSON.stringify(res.json)).not.toContain("secret-token");
  });

  it("answers 400 with the reason for a push it will not store", async () => {
    const d = sessionsDep();
    const res = await handleRest(post({ domain: "example.com", cookies: [] }), deps({ sessions: d.sessions }));
    expect(res.status).toBe(400);
    expect((res.json as { error: string }).error).toContain("sign in");
    expect(d.seen).toEqual([]);
  });

  it("enrolls the saved login in the account pool only when the push opts in", async () => {
    const d = sessionsDep();
    const enrolled: Array<{ domain: string; account: string; count: number }> = [];
    const enrollPool = async (input: { domain: string; account: string; cookies: unknown[] }) => {
      enrolled.push({ domain: input.domain, account: input.account, count: input.cookies.length });
      return { platform: "x", label: "saved" };
    };
    const xCookie = { name: "auth_token", value: "x-secret", domain: ".x.com", path: "/" };
    const optIn = await handleRest(
      post({ domain: "x.com", cookies: [xCookie], enrollPool: true }),
      deps({ sessions: d.sessions, enrollPool }),
    );
    expect(optIn.status).toBe(200);
    expect(enrolled).toEqual([{ domain: "x.com", account: "", count: 1 }]);
    expect(optIn.json).toMatchObject({ saved: { domain: "x.com" }, pool: { platform: "x", label: "saved" } });
    expect(JSON.stringify(optIn.json)).not.toContain("x-secret");

    const optOut = await handleRest(post({ domain: "x.com", cookies: [xCookie] }), deps({ sessions: d.sessions, enrollPool }));
    expect(optOut.status).toBe(200);
    expect(enrolled).toHaveLength(1);
    expect(optOut.json).not.toHaveProperty("pool");
  });

  it("refuses an enrollment the server cannot make, and reports the reason", async () => {
    const d = sessionsDep();
    const xCookie = { name: "auth_token", value: "x-secret", domain: ".x.com", path: "/" };
    const noHook = await handleRest(
      post({ domain: "x.com", cookies: [xCookie], enrollPool: true }),
      deps({ sessions: d.sessions }),
    );
    expect(noHook.status).toBe(503);
    const noExit = await handleRest(
      post({ domain: "x.com", cookies: [xCookie], enrollPool: true }),
      deps({
        sessions: d.sessions,
        enrollPool: async () => {
          throw Object.assign(new Error("no residential exit is configured for x.com (HYPERCRAWL_NATIVE_PROXY_X_COM)"), { status: 409 });
        },
      }),
    );
    expect(noExit.status).toBe(409);
    expect(noExit.json).toMatchObject({ error: expect.stringMatching(/HYPERCRAWL_NATIVE_PROXY_X_COM/) });
  });

  it("fails closed without a key, and for a key scoped away from sessions", async () => {
    const d = sessionsDep();
    const noKey = await handleRest(
      { method: "POST", path: "/v1/sessions", headers: {}, body: { domain: "linkedin.com", cookies: [cookie] } },
      deps({ sessions: d.sessions }),
    );
    expect(noKey.status).toBe(401);
    const scoped = await handleRest(
      post({ domain: "linkedin.com", cookies: [cookie] }, "hc_crawl_only"),
      deps({
        sessions: d.sessions,
        resolveTenant: async () => ({ tenantId: "acme", permissions: ["crawl"] }),
      }),
    );
    expect(scoped.status).toBe(403);
    expect(d.seen).toEqual([]);
  });

  it("lists and deletes by domain, 404 when there is nothing to delete", async () => {
    const d = sessionsDep();
    const list = await handleRest(
      { method: "GET", path: "/v1/sessions", headers: auth("hc_good"), body: undefined },
      deps({ sessions: d.sessions }),
    );
    expect(list.status).toBe(200);
    expect(list.json).toEqual({ sessions: [expect.objectContaining({ domain: "linkedin.com" })] });
    const del = (domain: string) =>
      handleRest({ method: "DELETE", path: "/v1/sessions", headers: auth("hc_good"), body: { domain } }, deps({ sessions: d.sessions }));
    expect((await del("linkedin.com")).status).toBe(200);
    expect((await del("x.com")).status).toBe(404);
  });

  it("verifies a save before storing it and emits a session notice without cookie values", async () => {
    const d = sessionsDep();
    const notices: Array<{ domain: string; cookieCount: number }> = [];
    const verifySession = vi.fn(async () => ({ ok: true as const }));
    const res = await handleRest(
      post({ domain: "facebook.com", cookies: [
        { name: "c_user", value: "fixture-user", domain: ".facebook.com", path: "/" },
        { name: "xs", value: "fixture-secret", domain: ".facebook.com", path: "/" },
      ] }),
      deps({
        sessions: d.sessions,
        verifySession,
        onSessionSaved: (notice) => { notices.push({ domain: notice.domain, cookieCount: notice.cookieCount }); },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ verify: { ok: true, method: "live" }, saved: { domain: "facebook.com", cookieCount: 2 } });
    expect(notices).toEqual([{ domain: "facebook.com", cookieCount: 2 }]);
    expect(JSON.stringify(res.json)).not.toContain("fixture-secret");
    expect(JSON.stringify(res.json)).not.toContain("fixture-user");
    expect(verifySession).toHaveBeenCalledOnce();
    expect(d.seen).toEqual([{ tenant: "acme", domain: "facebook.com", count: 2 }]);
  });

  it("refuses an unverified login before saving or notifying", async () => {
    const d = sessionsDep();
    const notices: unknown[] = [];
    const res = await handleRest(
      post({ domain: "facebook.com", cookies: [
        { name: "c_user", value: "fixture-user", domain: ".facebook.com", path: "/" },
        { name: "xs", value: "fixture-secret", domain: ".facebook.com", path: "/" },
      ] }),
      deps({
        sessions: d.sessions,
        verifySession: async () => ({ ok: false, reason: "facebook.com is not signed in (the server opened a sign-in page). Nothing was saved." }),
        onSessionSaved: (notice) => { notices.push(notice); },
      }),
    );
    expect(res.status).toBe(422);
    expect((res.json as { error: string }).error).toMatch(/not signed in/);
    expect(d.seen).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("treats a successful profile seed as the live check and still notifies", async () => {
    const d = sessionsDep();
    const notices: string[] = [];
    const res = await handleRest(
      post({ domain: "example.com", cookies: [{ name: "sid", value: "fixture-secret", domain: ".example.com", path: "/" }] }),
      deps({
        sessions: d.sessions,
        siteSession: { seed: async () => ({ account: "acct", storedIn: "server-site-profile" as const }) },
        onSessionSaved: (notice) => { notices.push(notice.domain); },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ verify: { ok: true, method: "profile" } });
    expect(notices).toEqual(["example.com"]);
  });

  it("reports that verification is off when the server has no checker, and does not notify", async () => {
    const d = sessionsDep();
    const notices: unknown[] = [];
    const res = await handleRest(
      post({ domain: "example.com", cookies: [{ name: "sid", value: "fixture-secret", domain: ".example.com", path: "/" }] }),
      deps({ sessions: d.sessions, onSessionSaved: (notice) => { notices.push(notice); } }),
    );
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ verify: { ok: false, reason: expect.stringMatching(/not enabled/) } });
    expect(notices).toEqual([]);
  });

  it("answers 503 when no session store is wired", async () => {
    const res = await handleRest(post({ domain: "linkedin.com", cookies: [cookie] }), deps());
    expect(res.status).toBe(503);
  });
});

describe("POST /v1/platform", () => {
  const call = (body: unknown, d = deps({ platform: async (req) => ({ kind: "posts", records: [], req, tenantSeen: currentTenant() }) })) =>
    handleRest({ method: "POST", path: "/v1/platform", headers: auth("hc_good"), body }, d);

  it("runs the platform reader under the key's tenant", async () => {
    const res = await call({ platform: "x", capability: "posts", url: "https://x.com/Altimor", limit: 20 });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ req: { platform: "x", capability: "posts", url: "https://x.com/Altimor", limit: 20 }, tenantSeen: "acme" });
  });

  it("passes the caller's purpose to the reader", async () => {
    const res = await call({ platform: "x", capability: "posts", url: "https://x.com/a", purpose: "daily digest" });
    expect(res.json).toMatchObject({ req: { purpose: "daily digest" } });
  });

  it("rejects a purpose that is not short text", async () => {
    expect((await call({ platform: "x", capability: "posts", url: "https://x.com/a", purpose: 7 })).status).toBe(400);
    expect((await call({ platform: "x", capability: "posts", url: "https://x.com/a", purpose: "a".repeat(301) })).status).toBe(400);
  });

  it("rejects bad input and unauthenticated calls", async () => {
    expect((await call({ capability: "posts", url: "https://x.com/a" })).status).toBe(400);
    expect((await call({ platform: "x", url: "https://x.com/a" })).status).toBe(400);
    expect((await call({ platform: "x", capability: "posts" })).status).toBe(400);
    expect((await call({ platform: "x", capability: "posts", url: "https://x.com/a", limit: 500 })).status).toBe(400);
    const anon = await handleRest({ method: "POST", path: "/v1/platform", headers: {}, body: { platform: "x", capability: "posts", url: "https://x.com/a" } }, deps({ platform: async () => ({}) }));
    expect(anon.status).toBe(401);
  });

  it("says so when platform readers are not wired", async () => {
    expect((await call({ platform: "x", capability: "posts", url: "https://x.com/a" }, deps())).status).toBe(503);
  });
});

describe("REST egress policy", () => {
  const post = (path: string, body: unknown) => ({ method: "POST", path, headers: auth("hc_good"), body });

  it.each([
    ["/v1/crawl", "http://169.254.169.254/latest/meta-data/"],
    ["/v1/crawl", "file:///etc/passwd"],
    ["/v1/crawl", "http://127.0.0.1:5432/"],
    ["/v1/crawl", "http://[::ffff:10.0.0.1]/"],
    ["/v1/acquire", "http://localhost:8080/admin"],
    ["/v1/acquire", "http://192.168.1.1/"],
  ])("%s refuses %s with 400 before dispatch", async (path, url) => {
    const crawl = vi.fn(async () => ({}));
    const acquire = vi.fn(async () => ({}));
    const r = await handleRest(post(path, { url }), deps({ crawl, acquire } as Partial<RestFacadeDeps>));
    expect(r.status).toBe(400);
    expect((r.json as { error: string }).error).toMatch(/egress denied/);
    expect(crawl).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
  });

  it("still dispatches a public literal", async () => {
    const r = await handleRest(post("/v1/crawl", { url: "https://93.184.216.34/" }), deps());
    expect(r.status).toBe(200);
  });
});
