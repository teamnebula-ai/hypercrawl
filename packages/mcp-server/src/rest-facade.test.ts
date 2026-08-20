/**
 * REST façade — the tenant-aware HTTP surface for non-MCP callers (NEBOS,
 * Trigger.dev). Tests the pure request handler: API-key auth resolves the tenant
 * and every authed operation runs UNDER that tenant (verified via the ambient
 * tenant context), unknown/absent keys fail closed, and health/openapi are open.
 */

import { describe, it, expect } from "vitest";
import { handleRest, type RestFacadeDeps } from "./rest-facade.js";
import { currentTenant } from "./tenant-context.js";

function deps(overrides: Partial<RestFacadeDeps> = {}): RestFacadeDeps {
  return {
    resolveTenant: async (key) =>
      key === "hc_good" ? { tenantId: "acme" } : null,
    crawl: async (url) => ({ url, tenantSeen: currentTenant(), markdown: `# ${url}` }),
    search: async (query) => ({ query, tenantSeen: currentTenant(), results: [] }),
    acquire: async (url) => ({ url, tenantSeen: currentTenant(), data: [{ ok: 1 }], via: "hydration", costUsd: 0, blocked: false }),
    openApiSpec: { openapi: "3.1.0", info: { title: "HyperCrawl", version: "1" }, paths: {} },
    ...overrides,
  };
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

  it("when auth is disabled, runs without a key (local dev) and no tenant context", async () => {
    const res = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: {}, body: { url: "https://x/" } },
      deps({ authDisabled: true })
    );
    expect(res.status).toBe(200);
    // No key resolved, no tenant context established — falls back to process default.
    expect((res.json as { tenantSeen?: string }).tenantSeen).toBeUndefined();
  });

  it("does not resolve a tenant for the unauth routes", async () => {
    let called = false;
    const d = deps({ resolveTenant: async () => { called = true; return null; } });
    await handleRest({ method: "GET", path: "/v1/health", headers: auth("hc_good"), body: undefined }, d);
    expect(called).toBe(false);
  });
});
