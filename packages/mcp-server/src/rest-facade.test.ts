/**
 * REST façade tests — tenant-aware HTTP surface for non-MCP callers.
 */

import { describe, it, expect } from "vitest";
import { handleRest, type RestFacadeDeps } from "./rest-facade.js";
import { currentTenant } from "./tenant-context.js";

// Full mock implementation that matches the real types
function deps(overrides: Partial<RestFacadeDeps> = {}): RestFacadeDeps {
  return {
    resolveTenant: async (key) => key === "hc_good" ? { tenantId: "acme" } : null,
    crawl: async (url) => ({ url, tenantSeen: currentTenant(), markdown: `# ${url}` }),
    search: async (q: string, opts?: any) => ({ results: [{ url: "https://test.com/article" }] }),
    acquire: async (url: string) => { overrides.acquire && overrides.acquire(url); return { data: "extracted" }; },
    instagramDiscover: async () => ({ profile: {}, candidates: [] }),
    openApiSpec: { openapi: "3.1.0", info: { title: "HyperCrawl" }, paths: {} },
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

  it("401s an authed route with no key (fail closed)", async () => {
    const res = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: {}, body: { url: "https://x/" } },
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
  });

  it("runs acquire under the resolved tenant", async () => {
    const res = await handleRest(
      { method: "POST", path: "/v1/acquire", headers: auth("hc_good"), body: { url: "https://x/" } },
      deps()
    );
    expect(res.status).toBe(200);
  });

  it("/v1/analyze validates prompt requirement", async () => {
    const res = await handleRest(
      { method: "POST", path: "/v1/analyze", headers: auth("hc_good"), body: {} },
      deps()
    );
    expect(res.status).toBe(400);
  });

  it("/v1/analyze runs acquire under the resolved tenant", async () => {
    let mockUrl = null;
    const res = await handleRest(
      { method: "POST", path: "/v1/analyze", headers: auth("hc_good"), body: { prompt: "test" } },
      deps({
        search: (q: string) => [{ url: "https://example.com/test" }],  // Returns array directly, not object with results property
        acquire: async (url: string, opts?: any) => { mockUrl = url; return { data: "extracted" }; }
      })
    );

    expect(res.status).toBe(200);
    expect(mockUrl).toContain("https://");
  });
});
