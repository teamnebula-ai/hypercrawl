/**
 * /v1/instagram/accounts through the real façade: scope, the off-by-default
 * flag, the org header, and tenant isolation. The store is an in-memory fake
 * keyed by tenant; the Postgres store has its own test in packages/registry.
 */
import { describe, it, expect, vi } from "vitest";
import { LoginLimitError } from "./account-proxy.js";
import { LoginPageHttpError } from "./guided-login.js";
import type { AccountBrowserResult } from "./account-browser.js";
import type { OrgAccount } from "@hypercrawl/registry";
import { handleRest, type RestFacadeDeps } from "./rest-facade.js";
import { handleInstagramAccounts, type OrgAccountStoreLike } from "./instagram-accounts.js";
import { currentTenant } from "./tenant-context.js";

function fakeStore(): OrgAccountStoreLike {
  const rows = new Map<string, OrgAccount & { tenantId: string }>();
  let n = 0;
  return {
    enroll: async ({ tenantId, platform, label, externalOrgId, proxyUrl, proxyGeo }) => {
      const found = [...rows.values()].find((r) => r.tenantId === tenantId && r.label === label);
      if (found) return found;
      const row = { id: `00000000-0000-4000-8000-00000000000${++n}`, tenantId, platform, label, externalOrgId, proxyUrl,
        ...(proxyGeo ? { proxyGeo } : {}), health: "unverified" as const };
      rows.set(row.id, row);
      return row;
    },
    get: async (tenantId, id) => { const r = rows.get(id); return r && r.tenantId === tenantId ? r : null; },
    remove: async (tenantId, id) => { const r = rows.get(id); return r && r.tenantId === tenantId && rows.delete(id) ? 1 : 0; },
    listPins: async (tenantId) => [...rows.values()].filter((r) => r.tenantId === tenantId),
  };
}

const ON = { HYPERCRAWL_INSTAGRAM_ACTIONS: "1", HYPERCRAWL_PROXY: "http://u-{session}-country-{country}-city-{city}:pw@proxy.test:1" };

const login = {
  start: vi.fn(async (_i: { platform: string; label: string; tenantId: string; accountId: string }) =>
    ({ loginId: "tok", liveUrl: "https://hc.test/live/tok", expiresAt: "2026-10-12T10:10:00.000Z" })),
  statusFor: vi.fn((loginId: string, tenantId: string) =>
    (loginId === "tok" && tenantId === "A" ? { loginId, accountId: "00000000-0000-4000-8000-000000000001", platform: "instagram", label: "hs:org-a:dm-1", state: "saved" as const, expiresAt: "x" } : undefined)),
};
const verify = vi.fn(async (): Promise<AccountBrowserResult<boolean>> => ({ ok: true, value: true }));

function deps(env: Record<string, string | undefined> = ON, store = fakeStore()): RestFacadeDeps {
  return {
    resolveTenant: async (key) => (key === "hc_A" ? { tenantId: "A" } : key === "hc_B" ? { tenantId: "B" }
      : key === "hc_crawl" ? { tenantId: "A", permissions: ["crawl"] }
      : key === "hc_exit" ? { tenantId: "A", permissions: ["instagram_proxy_read"] }
      : key === "hc_exit_B" ? { tenantId: "B", permissions: ["instagram_proxy_read"] } : null),
    crawl: async () => ({}), search: async () => ({}), acquire: async () => ({}),
    instagramDiscover: async () => ({ profile: {}, candidates: [], authenticated: false }),
    openApiSpec: {},
    instagramAccounts: (req) => handleInstagramAccounts(req, { store, env, tenantId: () => currentTenant() ?? "local", login, verify }),
  };
}

const call = (d: RestFacadeDeps, method: string, path: string, key = "hc_A", org: string | undefined = "org-a", body?: unknown) =>
  handleRest({ method, path, headers: { authorization: `Bearer ${key}`, ...(org ? { "x-hyperscale-org": org } : {}) }, body }, d);
const enrollBody = { externalOrgId: "org-a", externalRef: "dm-1", geo: { country: "US", city: "Austin" } };

describe("/v1/instagram/accounts", () => {
  it.each(["", " ", "*", "org-a,", "org-a, bad/id"])("fails closed for explicit invalid organization scope %j", async (scope) => {
    const res = await call(deps({ ...ON, HYPERCRAWL_INSTAGRAM_ORG_IDS: scope }), "POST", "/v1/instagram/accounts", "hc_A", "org-a", enrollBody);
    expect(res).toMatchObject({ status: 503, json: { code: "ORG_ALLOWLIST_INVALID" } });
  });

  it.each([
    ["POST", "/v1/instagram/accounts"], ["GET", "/v1/instagram/accounts/account"],
    ["DELETE", "/v1/instagram/accounts/account"], ["POST", "/v1/instagram/accounts/account/login"],
    ["GET", "/v1/instagram/accounts/account/login/token"], ["POST", "/v1/instagram/accounts/account/verify"],
    ["POST", "/v1/instagram/accounts/account/followers"], ["POST", "/v1/instagram/accounts/account/stories"],
    ["POST", "/v1/instagram/accounts/account/friendships"], ["POST", "/v1/instagram/accounts/account/proxy"],
    ["POST", "/v1/instagram/accounts/account/actions"], ["GET", "/v1/instagram/actions/receipt"],
  ])("blocks out-of-scope %s %s before account access", async (method, path) => {
    const store = fakeStore();
    const get = vi.spyOn(store, "get");
    const enroll = vi.spyOn(store, "enroll");
    const pins = vi.spyOn(store, "listPins");
    const res = await call(deps({ ...ON, HYPERCRAWL_INSTAGRAM_ORG_IDS: "org-b" }, store), method, path,
      path.endsWith("/proxy") ? "hc_exit" : "hc_A", "org-a", enrollBody);
    expect(res).toMatchObject({ status: 403, json: { code: "ORG_NOT_ENABLED" } });
    expect(get).not.toHaveBeenCalled(); expect(enroll).not.toHaveBeenCalled(); expect(pins).not.toHaveBeenCalled();
  });

  it("allows exact trimmed IDs without weakening the global switch or tenant/account binding", async () => {
    const env = { ...ON, HYPERCRAWL_INSTAGRAM_ORG_IDS: " org-a , org-b " };
    const store = fakeStore();
    const d = deps(env, store);
    const created = await call(d, "POST", "/v1/instagram/accounts", "hc_A", "org-a", enrollBody);
    expect(created.status).toBe(200);
    const path = `/v1/instagram/accounts/${(created.json as { accountId: string }).accountId}`;
    expect((await call(d, "GET", path)).status).toBe(200);
    expect((await call(d, "GET", path, "hc_B", "org-a")).status).toBe(404);
    for (const method of ["GET", "DELETE", "POST"]) {
      expect((await call(d, method, method === "POST" ? `${path}/login` : path, "hc_A", "org-b", {})).status).toBe(404);
    }
    expect((await call(d, "POST", "/v1/instagram/accounts", "hc_A", "org-b", enrollBody)).status).toBe(400);
    expect(await call(deps({ ...env, HYPERCRAWL_INSTAGRAM_ACTIONS: "0" }, store), "POST", `${path}/verify`))
      .toMatchObject({ status: 503, json: { code: "ACTIONS_DISABLED" } });
  });

  it("enrolls an unverified account pinned to a geo-matched sticky exit", async () => {
    const res = await call(deps(), "POST", "/v1/instagram/accounts", "hc_A", "org-a", enrollBody);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ health: "unverified", proxyGeo: { country: "us", city: "austin" } });
    expect(JSON.stringify(res.json)).not.toContain("pw@");
  });

  it("is off unless HYPERCRAWL_INSTAGRAM_ACTIONS=1", async () => {
    const res = await call(deps({}), "POST", "/v1/instagram/accounts", "hc_A", "org-a", enrollBody);
    expect(res).toMatchObject({ status: 503, json: { code: "ACTIONS_DISABLED" } });
  });

  it("needs the instagram_actions scope", async () => {
    const res = await call(deps(), "POST", "/v1/instagram/accounts", "hc_crawl", "org-a", enrollBody);
    expect(res.status).toBe(403);
  });

  it("requires the org header and a body org that matches it", async () => {
    expect((await call(deps(), "POST", "/v1/instagram/accounts", "hc_A", "", enrollBody)).status).toBe(400);
    expect((await call(deps(), "POST", "/v1/instagram/accounts", "hc_A", "org-b", enrollBody)).status).toBe(400);
  });

  it("gets and deletes an account for its own tenant and org", async () => {
    const d = deps();
    const { accountId } = (await call(d, "POST", "/v1/instagram/accounts", "hc_A", "org-a", enrollBody)).json as { accountId: string };
    const got = await call(d, "GET", `/v1/instagram/accounts/${accountId}`);
    expect(got).toMatchObject({ status: 200, json: { accountId, health: "unverified", igUserId: null, username: null,
      proxyGeo: { country: "us", city: "austin" } } });
    expect(await call(d, "DELETE", `/v1/instagram/accounts/${accountId}`)).toMatchObject({ status: 200, json: { deleted: true } });
    expect((await call(d, "GET", `/v1/instagram/accounts/${accountId}`)).status).toBe(404);
  });

  it("answers 404 to tenant B and to a wrong org header", async () => {
    const d = deps();
    const { accountId } = (await call(d, "POST", "/v1/instagram/accounts", "hc_A", "org-a", enrollBody)).json as { accountId: string };
    for (const [key, org] of [["hc_B", "org-a"], ["hc_A", "org-b"]] as const) {
      expect((await call(d, "GET", `/v1/instagram/accounts/${accountId}`, key, org)).status).toBe(404);
      expect((await call(d, "DELETE", `/v1/instagram/accounts/${accountId}`, key, org)).status).toBe(404);
    }
    expect((await call(d, "GET", `/v1/instagram/accounts/${accountId}`)).status).toBe(200);
  });
});

describe("/v1/instagram/accounts/:id login and verify", () => {
  async function enrolled() {
    const d = deps();
    const { accountId } = (await call(d, "POST", "/v1/instagram/accounts", "hc_A", "org-a", enrollBody)).json as { accountId: string };
    return { d, accountId };
  }

  it("starts a guided login for that one account and returns its link", async () => {
    const { d, accountId } = await enrolled();
    const res = await call(d, "POST", `/v1/instagram/accounts/${accountId}/login`, "hc_A", "org-a", {});
    expect(res).toMatchObject({ status: 200, json: { loginId: "tok", loginUrl: "https://hc.test/live/tok" } });
    expect(login.start).toHaveBeenLastCalledWith({ platform: "instagram", label: "hs:org-a:dm-1", tenantId: "A", accountId });
  });

  it("never accepts a password", async () => {
    const { d, accountId } = await enrolled();
    const res = await call(d, "POST", `/v1/instagram/accounts/${accountId}/login`, "hc_A", "org-a", { password: "hunter2" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.json)).not.toContain("hunter2");
  });

  it("answers 429 LOGIN_LIMITED when the 3-per-hour limiter refuses", async () => {
    const { d, accountId } = await enrolled();
    login.start.mockRejectedValueOnce(new LoginLimitError("3 login attempts for this account in the last hour; wait 40 min"));
    const res = await call(d, "POST", `/v1/instagram/accounts/${accountId}/login`, "hc_A", "org-a", {});
    expect(res).toMatchObject({ status: 429, json: { code: "LOGIN_LIMITED" } });
  });

  it("returns upstream throttling without a live URL or an automatic retry", async () => {
    const { d, accountId } = await enrolled();
    login.start.mockClear();
    login.start.mockRejectedValueOnce(new LoginPageHttpError(429, 120));
    const res = await call(d, "POST", `/v1/instagram/accounts/${accountId}/login`, "hc_A", "org-a", {});
    expect(res).toMatchObject({ status: 429, json: { ok: false, code: "RATE_LIMITED", retryable: false, retryAfterSec: 120 } });
    expect(res.json).not.toHaveProperty("loginUrl");
    expect(login.start).toHaveBeenCalledTimes(1);
  });

  it("does not invent a cooldown or expose a failed document", async () => {
    const { d, accountId } = await enrolled();
    login.start.mockRejectedValueOnce(new LoginPageHttpError(503));
    const res = await call(d, "POST", `/v1/instagram/accounts/${accountId}/login`, "hc_A", "org-a", {});
    expect(res).toMatchObject({ status: 502, json: { code: "UNREADABLE", retryable: false } });
    expect(res.json).not.toHaveProperty("retryAfterSec");
    expect(res.json).not.toHaveProperty("loginUrl");
  });

  it("reports login status only to the tenant that started it", async () => {
    const { d, accountId } = await enrolled();
    expect(await call(d, "GET", `/v1/instagram/accounts/${accountId}/login/tok`)).toMatchObject({ status: 200, json: { state: "saved" } });
    expect((await call(d, "GET", `/v1/instagram/accounts/${accountId}/login/other`)).status).toBe(404);
  });

  it("rejects a same-label token bound to another account", async () => {
    const { d, accountId } = await enrolled();
    login.statusFor.mockReturnValueOnce({ loginId: "tok", accountId: "different", platform: "instagram", label: "hs:org-a:dm-1", state: "saved", expiresAt: "x" });
    expect((await call(d, "GET", `/v1/instagram/accounts/${accountId}/login/tok`)).status).toBe(404);
  });

  it("passes a coded refusal through, such as LOGIN_REQUIRED", async () => {
    const { d, accountId } = await enrolled();
    verify.mockResolvedValueOnce({ ok: false, code: "LOGIN_REQUIRED" });
    const res = await call(d, "POST", `/v1/instagram/accounts/${accountId}/verify`, "hc_A", "org-a", {});
    expect(res).toMatchObject({ status: 200, json: { ok: false, code: "LOGIN_REQUIRED", health: "unverified" } });
  });

  it("answers 409 ACCOUNT_BUSY while another call holds the account", async () => {
    const { d, accountId } = await enrolled();
    verify.mockResolvedValueOnce({ ok: false, code: "ACCOUNT_BUSY" });
    const res = await call(d, "POST", `/v1/instagram/accounts/${accountId}/verify`, "hc_A", "org-a", {});
    expect(res).toMatchObject({ status: 409, json: { code: "ACCOUNT_BUSY" } });
  });

  it("verifies that one account in the caller's tenant", async () => {
    const { d, accountId } = await enrolled();
    const res = await call(d, "POST", `/v1/instagram/accounts/${accountId}/verify`, "hc_A", "org-a", {});
    expect(res).toMatchObject({ status: 200, json: { ok: true } });
    expect(verify).toHaveBeenLastCalledWith("A", accountId);
  });

  it("does not let tenant B start a login or verify tenant A's account", async () => {
    const { d, accountId } = await enrolled();
    expect((await call(d, "POST", `/v1/instagram/accounts/${accountId}/login`, "hc_B", "org-a", {})).status).toBe(404);
    expect((await call(d, "POST", `/v1/instagram/accounts/${accountId}/verify`, "hc_B", "org-a", {})).status).toBe(404);
  });
});

describe("POST /v1/instagram/accounts/:id/proxy", () => {
  const EXIT = { HYPERCRAWL_INSTAGRAM_ACTIONS: "1", HYPERCRAWL_PROXY: "http://u-{session}-country-{country}:s3cr3t%2Fexit@proxy.test:12321" };
  async function enrolled(env: Record<string, string | undefined> = EXIT) {
    const store = fakeStore();
    const { accountId } = (await call(deps(env, store), "POST", "/v1/instagram/accounts", "hc_A", "org-a",
      { externalOrgId: "org-a", externalRef: "dm-1", geo: { country: "US" } })).json as { accountId: string };
    return { d: deps(env, store), store, path: `/v1/instagram/accounts/${accountId}/proxy` };
  }

  it("returns the account's pinned exit to a key with instagram_proxy_read", async () => {
    const { d, path } = await enrolled();
    const res = await call(d, "POST", path, "hc_exit");
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ protocol: "http", host: "proxy.test", port: 12321,
      username: expect.stringMatching(/^u-[0-9a-f]{12}-country-us$/), password: "s3cr3t/exit" });
  });

  it("answers 403 to every key without the scope, including a full-access key", async () => {
    const { d, path } = await enrolled();
    for (const key of ["hc_A", "hc_crawl"]) {
      const res = await call(d, "POST", path, key);
      expect(res.status).toBe(403);
      expect(JSON.stringify(res.json)).not.toContain("s3cr3t");
    }
  });

  it("answers 404 to tenant B and to a wrong org header", async () => {
    const { d, path } = await enrolled();
    expect((await call(d, "POST", path, "hc_exit_B", "org-a")).status).toBe(404);
    expect((await call(d, "POST", path, "hc_exit", "org-b")).status).toBe(404);
  });

  it("is off with the other writes unless HYPERCRAWL_INSTAGRAM_ACTIONS=1", async () => {
    const { store, path } = await enrolled();
    const res = await call(deps({ HYPERCRAWL_PROXY: EXIT.HYPERCRAWL_PROXY }, store), "POST", path, "hc_exit");
    expect(res).toMatchObject({ status: 503, json: { code: "ACTIONS_DISABLED" } });
  });

  it("refuses an exit Unipile cannot use without echoing it", async () => {
    const { d, path } = await enrolled({ HYPERCRAWL_INSTAGRAM_ACTIONS: "1", HYPERCRAWL_PROXY: "ftp://u:s3cr3t@proxy.test:21" });
    const res = await call(d, "POST", path, "hc_exit");
    expect(res).toMatchObject({ status: 503, json: { code: "PROXY_ERROR" } });
    expect(JSON.stringify(res.json)).not.toContain("s3cr3t");
  });

  it("never writes the password to the console", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    try {
      const { d, path } = await enrolled();
      await call(d, "POST", path, "hc_exit");
      await call(d, "POST", path, "hc_A");
      const printed = spies.flatMap((s) => s.mock.calls).map((args) => args.map(String).join(" ")).join("\n");
      expect(printed).not.toContain("s3cr3t");
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});
