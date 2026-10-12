/**
 * /v1/instagram/accounts through the real façade: scope, the off-by-default
 * flag, the org header, and tenant isolation. The store is an in-memory fake
 * keyed by tenant; the Postgres store has its own test in packages/registry.
 */
import { describe, it, expect, vi } from "vitest";
import { LoginLimitError } from "./account-proxy.js";
import type { OrgAccount } from "@hypercrawl/registry";
import { handleRest, type RestFacadeDeps } from "./rest-facade.js";
import { handleInstagramAccounts, type OrgAccountStoreLike } from "./instagram-accounts.js";
import { currentTenant } from "./tenant-context.js";

const sessions = new Map<string, { cookies: Array<{ name: string; value: string }>; origins: [] }>();

function fakeStore(): OrgAccountStoreLike {
  const rows = new Map<string, OrgAccount & { tenantId: string }>();
  let n = 0;
  return {
    enroll: async ({ tenantId, platform, label, externalOrgId, proxyUrl }) => {
      const found = [...rows.values()].find((r) => r.tenantId === tenantId && r.label === label);
      if (found) return found;
      const row = { id: `00000000-0000-4000-8000-00000000000${++n}`, tenantId, platform, label, externalOrgId, proxyUrl, health: "unverified" as const };
      rows.set(row.id, row);
      return row;
    },
    get: async (tenantId, id) => { const r = rows.get(id); return r && r.tenantId === tenantId ? r : null; },
    remove: async (tenantId, id) => { const r = rows.get(id); return r && r.tenantId === tenantId && rows.delete(id) ? 1 : 0; },
    listPins: async (tenantId) => [...rows.values()].filter((r) => r.tenantId === tenantId),
    getSession: async (tenantId, id) => (rows.get(id)?.tenantId === tenantId ? sessions.get(id) ?? { cookies: [], origins: [] } : null),
    markVerified: async (tenantId, id, v) => {
      const r = rows.get(id);
      if (r?.tenantId !== tenantId) return;
      r.health = v.ok ? "healthy" : "cooling";
      if (v.platformUserId) r.platformUserId = v.platformUserId;
    },
  };
}

const ON = { HYPERCRAWL_INSTAGRAM_ACTIONS: "1", HYPERCRAWL_PROXY: "http://u-{session}-country-{country}-city-{city}:pw@proxy.test:1" };

const login = {
  start: vi.fn(async (_i: { platform: string; label: string; tenantId: string; accountId: string }) =>
    ({ loginId: "tok", liveUrl: "https://hc.test/live/tok", expiresAt: "2026-10-12T10:10:00.000Z" })),
  statusFor: vi.fn((loginId: string, tenantId: string) =>
    (loginId === "tok" && tenantId === "A" ? { loginId, platform: "instagram", label: "hs:org-a:dm-1", state: "saved" as const, expiresAt: "x" } : undefined)),
};
const probe = vi.fn(async () => true);

function deps(env: Record<string, string | undefined> = ON, store = fakeStore()): RestFacadeDeps {
  return {
    resolveTenant: async (key) => (key === "hc_A" ? { tenantId: "A" } : key === "hc_B" ? { tenantId: "B" }
      : key === "hc_crawl" ? { tenantId: "A", permissions: ["crawl"] } : null),
    crawl: async () => ({}), search: async () => ({}), acquire: async () => ({}),
    instagramDiscover: async () => ({ profile: {}, candidates: [], authenticated: false }),
    openApiSpec: {},
    instagramAccounts: (req) => handleInstagramAccounts(req, { store, env, tenantId: () => currentTenant() ?? "local", login, probe }),
  };
}

const call = (d: RestFacadeDeps, method: string, path: string, key = "hc_A", org: string | undefined = "org-a", body?: unknown) =>
  handleRest({ method, path, headers: { authorization: `Bearer ${key}`, ...(org ? { "x-hyperscale-org": org } : {}) }, body }, d);
const enrollBody = { externalOrgId: "org-a", externalRef: "dm-1", geo: { country: "US", city: "Austin" } };

describe("/v1/instagram/accounts", () => {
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
    expect(got).toMatchObject({ status: 200, json: { accountId, health: "unverified", igUserId: null, username: null } });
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

  it("reports login status only to the tenant that started it", async () => {
    const { d, accountId } = await enrolled();
    expect(await call(d, "GET", `/v1/instagram/accounts/${accountId}/login/tok`)).toMatchObject({ status: 200, json: { state: "saved" } });
    expect((await call(d, "GET", `/v1/instagram/accounts/${accountId}/login/other`)).status).toBe(404);
  });

  it("says LOGIN_REQUIRED on verify when there is no Instagram session yet", async () => {
    const { d, accountId } = await enrolled();
    const res = await call(d, "POST", `/v1/instagram/accounts/${accountId}/verify`, "hc_A", "org-a", {});
    expect(res).toMatchObject({ status: 200, json: { ok: false, code: "LOGIN_REQUIRED" } });
  });

  it("verifies behind the account's own exit and records the Instagram user id", async () => {
    const { d, accountId } = await enrolled();
    sessions.set(accountId, { cookies: [{ name: "sessionid", value: "s" }, { name: "ds_user_id", value: "4242" }], origins: [] });
    const res = await call(d, "POST", `/v1/instagram/accounts/${accountId}/verify`, "hc_A", "org-a", {});
    expect(res).toMatchObject({ status: 200, json: { ok: true, health: "healthy", igUserId: "4242" } });
    expect(probe).toHaveBeenLastCalledWith(sessions.get(accountId), expect.stringContaining("country-us"));
  });

  it("does not let tenant B start a login or verify tenant A's account", async () => {
    const { d, accountId } = await enrolled();
    expect((await call(d, "POST", `/v1/instagram/accounts/${accountId}/login`, "hc_B", "org-a", {})).status).toBe(404);
    expect((await call(d, "POST", `/v1/instagram/accounts/${accountId}/verify`, "hc_B", "org-a", {})).status).toBe(404);
  });
});
