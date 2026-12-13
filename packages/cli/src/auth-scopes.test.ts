import { describe, expect, it, vi } from "vitest";
import {
  authorizeLegacyRest, authorizeRestScope, requiredMcpScopes, requiredRestScope, requiredToolScope, withAuth,
} from "./auth-gate.js";
import { parseRequestedScopes } from "./oauth.js";

const KEY_READ = `hc_${"1".repeat(48)}`;
const KEY_RUN = `hc_${"2".repeat(48)}`;
const KEY_ADMIN = `hc_${"3".repeat(48)}`;
const KEY_ALL = `hc_${"4".repeat(48)}`;
const KEY_LEGACY = `hc_${"5".repeat(48)}`;
const scopesFor: Record<string, string[] | undefined> = {
  [KEY_READ]: ["read"], [KEY_RUN]: ["read", "run"], [KEY_ADMIN]: ["read", "admin"], [KEY_ALL]: ["read", "run", "admin"],
  [KEY_LEGACY]: undefined,
};
const resolveApiKey = async (key: string) =>
  key in scopesFor ? { tenantId: "t1", userId: "u1", permissions: [], ...(scopesFor[key] ? { scopes: scopesFor[key] } : {}) } : null;

const req = (opts: { token?: string; apiKey?: string; addr?: string; method?: string; url?: string } = {}) => ({
  headers: {
    ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    ...(opts.apiKey ? { "x-api-key": opts.apiKey } : {}),
  },
  socket: { remoteAddress: opts.addr ?? "198.51.100.7" },
  method: opts.method ?? "POST",
  url: opts.url ?? "/mcp",
}) as never;

function res() {
  return {
    statusCode: 200, headersSent: false, headers: {} as Record<string, string>, body: undefined as string | undefined,
    setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; },
    end(chunk?: string) { this.body = chunk; this.headersSent = true; },
  };
}

const call = (name: string, args: Record<string, unknown> = {}) =>
  ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

describe("tool scope mapping", () => {
  it.each([
    ["hypercrawl_run_list", "read"], ["hypercrawl_dataset_get", "read"], ["hypercrawl_status", "read"],
    ["hypercrawl_auth_list", "read"], ["hypercrawl_crawl", "run"], ["hypercrawl_acquire", "run"],
    ["hypercrawl_agent", "run"], ["hypercrawl_browser_navigate", "run"], ["hypercrawl_schedule_create", "run"],
    ["hypercrawl_webhook_create", "admin"], ["hypercrawl_webhook_list", "admin"], ["hypercrawl_auth_save", "admin"],
    ["hypercrawl_account_save", "admin"], ["hypercrawl_cookie_sync", "admin"],
    // No metadata → fail closed (admin), never a silent `run`.
    ["hypercrawl_some_new_tool", "admin"], ["hypercrawl_tenant_delete", "admin"], ["hypercrawl_api_key_create", "admin"],
    ["not_a_hypercrawl_tool", "admin"], ["__proto__", "admin"], ["constructor", "admin"],
    // Phase 3 explicit metadata: pure reads that pattern rules classed as run.
    ["hypercrawl_tools", "read"], ["hypercrawl_tool_get", "read"], ["hypercrawl_browser_list", "read"],
  ])("%s needs %s", (name, scope) => {
    expect(requiredToolScope(name, {})).toBe(scope);
  });

  it("judges facades by the tool their action/mode routes to", () => {
    expect(requiredToolScope("hypercrawl_auth", { action: "list" })).toBe("read");
    expect(requiredToolScope("hypercrawl_auth", { action: "save" })).toBe("admin");
    expect(requiredToolScope("hypercrawl_auth", { action: "login_status" })).toBe("read");
    expect(requiredToolScope("hypercrawl_auth", { action: "account_verify" })).toBe("admin");
    expect(requiredToolScope("hypercrawl_auth", { action: "nope" })).toBe("admin");
    expect(requiredToolScope("hypercrawl_auth", {})).toBe("admin");
    expect(requiredToolScope("hypercrawl_runs", { action: "start" })).toBe("run");
    expect(requiredToolScope("hypercrawl_runs", { action: "get" })).toBe("read");
    expect(requiredToolScope("hypercrawl_runs", { action: "list" })).toBe("read");
    expect(requiredToolScope("hypercrawl_runs", { action: "dataset" })).toBe("read");
    expect(requiredToolScope("hypercrawl_browser", { action: "list" })).toBe("read");
    expect(requiredToolScope("hypercrawl_browser", { action: "click" })).toBe("run");
    expect(requiredToolScope("hypercrawl_extract", {})).toBe("run");
    expect(requiredToolScope("hypercrawl_extract", { action: "get" })).toBe("read");
    expect(requiredToolScope("hypercrawl_extract", { action: "generate", public: true })).toBe("run");
    expect(requiredToolScope("hypercrawl_crawl", { mode: "map" })).toBe("run");
    // Old multiplexed names that no tool registers are unknown: admin.
    expect(requiredToolScope("hypercrawl_session", { mode: "status" })).toBe("admin");
    expect(requiredToolScope("hypercrawl_webhooks", { action: "list" })).toBe("admin");
  });

  it("needs read for protocol methods and every element's scope for a batch", () => {
    expect(requiredMcpScopes({ jsonrpc: "2.0", method: "tools/list", id: 1 })).toEqual(["read"]);
    expect(requiredMcpScopes(undefined)).toEqual(["read"]);
    expect(requiredMcpScopes([call("hypercrawl_run_get"), call("hypercrawl_webhook_delete")])).toEqual(["read", "admin"]);
    expect(requiredMcpScopes(call(7 as never))).toEqual(["admin"]);
  });
});

describe("REST scope mapping", () => {
  it.each([
    ["GET", "/v1/healthz", null], ["GET", "/v1/openapi.json", null],
    ["GET", "/v1/datasets/abc/items", "read"], ["GET", "/v1/sessions", "read"], ["GET", "/v1/accounts", "read"],
    ["POST", "/v1/crawl", "run"], ["POST", "/v1/acquire", "run"], ["POST", "/v1/search", "run"],
    ["POST", "/v1/datasets", "run"], ["POST", "/v1/instagram/accounts/x1/like", "run"],
    ["POST", "/v1/sessions", "admin"], ["DELETE", "/v1/sessions", "admin"], ["POST", "/v1/accounts", "admin"],
    ["POST", "/v1/instagram/accounts", "admin"], ["DELETE", "/v1/instagram/accounts/x1", "admin"],
    ["POST", "/v1/instagram/accounts/x1/proxy", "admin"], ["POST", "/v1/instagram/accounts/x1/login", "admin"],
  ])("%s %s needs %s", (method, path, scope) => {
    expect(requiredRestScope(method, path)).toBe(scope);
  });
});

describe("withAuth scope enforcement", () => {
  it("refuses a read-only key a run tool with 403 insufficient_scope, and admits its reads", async () => {
    const handler = vi.fn(async () => {});
    const gated = withAuth({ resolveApiKey }, handler);
    const denied = res();
    await gated(req({ token: KEY_READ }), denied as never, call("hypercrawl_crawl", { url: "https://example.com" }));
    expect(denied.statusCode).toBe(403);
    expect(denied.headers["www-authenticate"]).toContain('error="insufficient_scope"');
    expect(denied.headers["www-authenticate"]).toContain('scope="run"');
    expect(handler).not.toHaveBeenCalled();
    await gated(req({ token: KEY_READ }), res() as never, call("hypercrawl_run_list"));
    await gated(req({ token: KEY_READ }), res() as never, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("needs admin for webhook management and run for crawling, independently", async () => {
    const handler = vi.fn(async () => {});
    const gated = withAuth({ resolveApiKey }, handler);
    const r1 = res();
    await gated(req({ token: KEY_RUN }), r1 as never, call("hypercrawl_webhook_create"));
    expect(r1.statusCode).toBe(403);
    const r2 = res();
    await gated(req({ token: KEY_ADMIN }), r2 as never, call("hypercrawl_crawl"));
    expect(r2.statusCode).toBe(403);
    await gated(req({ token: KEY_ADMIN }), res() as never, call("hypercrawl_webhook_create"));
    await gated(req({ token: KEY_ALL }), res() as never, call("hypercrawl_crawl"));
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("refuses a tool without scope metadata to read/run-only keys (fail closed)", async () => {
    const handler = vi.fn(async () => {});
    const gated = withAuth({ resolveApiKey }, handler);
    for (const key of [KEY_READ, KEY_RUN]) {
      const denied = res();
      await gated(req({ token: key }), denied as never, call("hypercrawl_brand_new_tool", { url: "https://example.com" }));
      expect(denied.statusCode).toBe(403);
      expect(denied.headers["www-authenticate"]).toContain('scope="admin"');
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it("treats a resolver without scopes (pre-scope keys) as full scope", async () => {
    const handler = vi.fn(async () => {});
    await withAuth({ resolveApiKey }, handler)(req({ token: KEY_LEGACY }), res() as never, call("hypercrawl_webhook_create"));
    expect(handler).toHaveBeenCalledOnce();
  });

  it("applies OAuth grant scopes", async () => {
    const handler = vi.fn(async () => {});
    const token = `hco_${"a".repeat(64)}`;
    const gated = withAuth({ resolveOAuthToken: async () => ({ tenantId: "t1", userId: "u1", scopes: ["read"] }) }, handler);
    const denied = res();
    await gated(req({ token }), denied as never, call("hypercrawl_acquire"));
    expect(denied.statusCode).toBe(403);
    await gated(req({ token }), res() as never, call("hypercrawl_run_get"));
    expect(handler).toHaveBeenCalledOnce();
  });
});

describe("multi-tenant mode fails closed", () => {
  it("refuses the shared token and the auth-disabled loopback bypass (no fallback tenant)", async () => {
    const handler = vi.fn(async () => {});
    const shared = "s".repeat(64);
    const r1 = res();
    await withAuth({ multiTenant: true, sharedToken: shared }, handler)(req({ token: shared }), r1 as never, {});
    expect(r1.statusCode).toBe(401);
    const r2 = res();
    await withAuth({ multiTenant: true, disabled: true }, handler)(req({ addr: "127.0.0.1" }), r2 as never, {});
    expect(r2.statusCode).toBe(401);
    expect(handler).not.toHaveBeenCalled();
    await withAuth({ multiTenant: true, resolveApiKey }, handler)(req({ token: KEY_ALL }), res() as never, {});
    expect(handler).toHaveBeenCalledOnce();
  });

  it("reads HYPERCRAWL_TENANCY=multi when the option is unset", async () => {
    const before = process.env.HYPERCRAWL_TENANCY;
    process.env.HYPERCRAWL_TENANCY = "multi";
    try {
      const handler = vi.fn(async () => {});
      const r = res();
      await withAuth({ sharedToken: "s".repeat(64) }, handler)(req({ token: "s".repeat(64) }), r as never, {});
      expect(r.statusCode).toBe(401);
      expect(await authorizeLegacyRest({ restToken: "rest" }, req({ token: "rest" }))).toBeNull();
    } finally {
      if (before === undefined) delete process.env.HYPERCRAWL_TENANCY; else process.env.HYPERCRAWL_TENANCY = before;
    }
  });

  it("refuses an invalid credential instead of resolving a default tenant", async () => {
    const handler = vi.fn(async () => {});
    const r = res();
    await withAuth({ multiTenant: true, resolveApiKey }, handler)(req({ token: `hc_${"9".repeat(48)}` }), r as never, {});
    expect(r.statusCode).toBe(401);
    const thrown = res();
    await withAuth({ multiTenant: true, resolveApiKey: async () => { throw new Error("db down"); } }, handler)(
      req({ token: KEY_ALL }), thrown as never, {});
    expect(thrown.statusCode).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("legacy REST and /v1 scope gates", () => {
  it("requires run for /crawl and /apply", async () => {
    expect(await authorizeLegacyRest({ resolveApiKey }, req({ token: KEY_READ }))).toBeNull();
    expect(await authorizeLegacyRest({ resolveApiKey }, req({ token: KEY_RUN }))).toMatchObject({ tenantId: "t1" });
  });

  it("refuses a /v1 route whose scope the key lacks and passes everything else to the façade", async () => {
    const opts = { resolveApiKey };
    expect(await authorizeRestScope(opts, req({ apiKey: KEY_READ, url: "/v1/crawl" }))).toEqual({ status: 403, error: "api key lacks the run scope" });
    expect(await authorizeRestScope(opts, req({ apiKey: KEY_READ, method: "GET", url: "/v1/datasets/d1?offset=0" }))).toBeNull();
    expect(await authorizeRestScope(opts, req({ token: KEY_RUN, url: "/v1/sessions" }))).toMatchObject({ status: 403 });
    expect(await authorizeRestScope(opts, req({ token: KEY_ADMIN, url: "/v1/sessions" }))).toBeNull();
    // Invalid or missing keys are the façade's 401 in single-tenant mode.
    expect(await authorizeRestScope(opts, req({ url: "/v1/crawl" }))).toBeNull();
    expect(await authorizeRestScope(opts, req({ method: "GET", url: "/v1/healthz" }))).toBeNull();
  });

  it("refuses /v1 without a tenant key in multi-tenant mode, including the loopback bypass", async () => {
    const opts = { resolveApiKey, multiTenant: true, disabled: true };
    expect(await authorizeRestScope(opts, req({ addr: "127.0.0.1", url: "/v1/crawl" }))).toMatchObject({ status: 401 });
    expect(await authorizeRestScope(opts, req({ apiKey: `hc_${"9".repeat(48)}`, url: "/v1/crawl" }))).toMatchObject({ status: 401 });
    expect(await authorizeRestScope(opts, req({ apiKey: KEY_RUN, url: "/v1/crawl" }))).toBeNull();
    expect(await authorizeRestScope(opts, req({ method: "GET", url: "/v1/health" }))).toBeNull();
  });
});

describe("OAuth requested scopes", () => {
  it("parses read/run/admin, treats mcp or nothing as everything, and rejects unknown values", () => {
    expect(parseRequestedScopes(null)).toBeUndefined();
    expect(parseRequestedScopes("mcp")).toBeUndefined();
    expect(parseRequestedScopes("run read")).toEqual(["read", "run"]);
    expect(parseRequestedScopes("admin")).toEqual(["admin"]);
    expect(parseRequestedScopes("root")).toBeNull();
  });
});
