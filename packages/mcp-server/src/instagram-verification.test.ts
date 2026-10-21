import { afterEach, describe, expect, it, vi } from "vitest";
import type { OrgAccount } from "@hypercrawl/registry";
import type { ServerDeps } from "./index.js";
import type { AccountBrowserDeps } from "./account-browser.js";
import { fakeInstagramPage } from "./instagram-web.fixtures.js";
import { buildRestFacadeDeps } from "./rest-wiring.js";
import { handleRest } from "./rest-facade.js";

// A public profile scrape can fail independently of the authenticated inbox.
const publicProbe = vi.hoisted(() => vi.fn(async () => false));
vi.mock("./account-probe.js", () => ({
  CANONICAL_URL: { instagram: "https://www.instagram.com/instagram/" },
  probeOnPage: publicProbe,
}));

afterEach(() => { vi.unstubAllEnvs(); publicProbe.mockClear(); });

function setup(status: number, body: unknown) {
  vi.stubEnv("HYPERCRAWL_INSTAGRAM_ACTIONS", "1");
  vi.stubEnv("HYPERCRAWL_INSTAGRAM_ORG_IDS", "org-a");
  const ig = fakeInstagramPage({ "GET /api/v1/direct_v2/inbox/?limit=1": () => ({ status, body }) });
  let row: OrgAccount = { id: "account-a", platform: "instagram", label: "hs:org-a:dm-a",
    externalOrgId: "org-a", health: "unverified", proxyUrl: "http://proxy.test:1" };
  const get = async (tenant: string, id: string) => tenant === "A" && id === row.id ? row : null;
  const open = vi.fn(async () => ({ page: ig.page, close: async () => {} }));
  const browser: AccountBrowserDeps = {
    store: {
      get, getSession: async () => ({ cookies: [{ name: "sessionid", value: "s" }, { name: "ds_user_id", value: "77" }], origins: [] }),
      markVerified: async (_t, _id, v) => { row = { ...row, health: v.ok ? "healthy" : "cooling",
        ...(v.cooldownMs ? { cooldownUntil: v.now + v.cooldownMs } : {}),
        ...(v.platformUserId ? { platformUserId: v.platformUserId } : {}),
        ...(v.platformUsername ? { platformUsername: v.platformUsername } : {}),
      }; },
      markLoginRequired: async () => { row = { ...row, health: "unverified" }; },
      refreshSession: async () => 1,
    },
    lock: async (_key, fn) => ({ busy: false, value: await fn() }), open,
  };
  const deps = buildRestFacadeDeps({ tenantId: "A", registry: {}, version: "test" } as ServerDeps, {
    resolveTenant: async () => ({ tenantId: "A", permissions: ["instagram_actions"] }),
    orgAccountStore: { get, enroll: async () => row, remove: async () => 0, listPins: async () => [] },
    accountBrowser: browser,
  });
  const verify = () => handleRest({ method: "POST", path: "/v1/instagram/accounts/account-a/verify",
    headers: { authorization: "Bearer hc_test", "x-hyperscale-org": "org-a" }, body: {},
  }, deps);
  return { verify, ig, open, row: () => row };
}

describe("native Instagram identity verification", () => {
  it("verifies a matching authenticated viewer even when a public profile scrape is unavailable", async () => {
    const h = setup(200, { status: "ok", viewer: { pk: 77, username: "acme" } });
    expect(await h.verify()).toMatchObject({ status: 200, json: { ok: true, health: "healthy", igUserId: "77", username: "acme" } });
    expect(publicProbe).not.toHaveBeenCalled();
    expect(h.ig.calls).toHaveLength(1);
    expect(h.open).toHaveBeenCalledWith(expect.objectContaining({ proxy: "http://proxy.test:1" }));
  });

  it.each([
    [401, { require_login: true }, "LOGIN_REQUIRED", "unverified"],
    [400, { status: "fail", message: "challenge_required", challenge: {} }, "CHALLENGE", "unverified"],
    [429, { status: "fail" }, "RATE_LIMITED", "cooling"],
    [404, { status: "fail" }, "UNREADABLE", "cooling"],
    [200, { status: "ok" }, "UNREADABLE", "cooling"],
    [200, { status: "ok", viewer: { pk: "not-an-id", username: "acme" } }, "UNREADABLE", "cooling"],
  ])("preserves provider outcome %s as %s instead of a code-less failed scrape", async (status, body, code, health) => {
    const h = setup(status as number, body);
    expect(await h.verify()).toMatchObject({ status: 200, json: { ok: false, code, health } });
    expect(h.ig.calls).toHaveLength(1);
  });

  it("retains the account's existing rate-limit cooldown and does not repeat the read", async () => {
    const h = setup(429, { status: "fail" });
    expect(await h.verify()).toMatchObject({ json: { code: "RATE_LIMITED", retryAfterSec: expect.any(Number) } });
    expect(h.row().cooldownUntil! - Date.now()).toBeGreaterThan(86_000_000);
    await h.verify();
    expect(h.ig.calls).toHaveLength(1);
  });

  it("does not persist or certify a different viewer identity", async () => {
    const h = setup(200, { status: "ok", viewer: { pk: 88, username: "other" } });
    expect(await h.verify()).toMatchObject({ json: { ok: false, code: "LOGIN_REQUIRED", health: "unverified" } });
    expect(h.row().platformUsername).toBeUndefined();
  });

  it("reports an uncertain browser failure without replaying the request", async () => {
    const h = setup(200, { status: "ok" });
    const evaluate = vi.spyOn(h.ig.page, "evaluate").mockRejectedValueOnce(new Error("synthetic transport failure"));
    expect(await h.verify()).toMatchObject({ json: { ok: false, code: "PROXY_ERROR", health: "cooling" } });
    expect(evaluate).toHaveBeenCalledTimes(1);
  });
});
