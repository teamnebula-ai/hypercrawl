/**
 * POST /v1/instagram/accounts/:id/friendships: whether up to 25 users follow
 * the org's account and whether it follows them. Instagram is a fake network;
 * the real route, parser and withAccountBrowser run.
 */
import { describe, expect, it } from "vitest";
import { handleRest, type RestFacadeDeps } from "./rest-facade.js";
import { handleInstagramAccounts } from "./instagram-accounts.js";
import { withAccountBrowser } from "./account-browser.js";
import { currentTenant } from "./tenant-context.js";
import { FAKE_ACCOUNT_ID, fakeAccount, fakeInstagramPage, type FakeRoute } from "./instagram-web.fixtures.js";

const SHOW_MANY = "POST /api/v1/friendships/show_many/";
const ok: FakeRoute = () => ({ status: 200, body: { status: "ok", friendship_statuses: {
  11: { following: false, followed_by: true, is_private: false },
  22: { following: true, followed_by: false, outgoing_request: false },
} } });

function setup(route: FakeRoute = ok, env: Record<string, string> = { HYPERCRAWL_INSTAGRAM_ACTIONS: "1" }) {
  const ig = fakeInstagramPage({ [SHOW_MANY]: route });
  const acct = fakeAccount(ig.page);
  const deps: RestFacadeDeps = {
    resolveTenant: async (key) => (key === "hc_A" ? { tenantId: "A" } : key === "hc_B" ? { tenantId: "B" } : null),
    crawl: async () => ({}), search: async () => ({}), acquire: async () => ({}), openApiSpec: {},
    instagramDiscover: async () => ({ profile: {}, candidates: [], authenticated: false }),
    instagramAccounts: (req) => handleInstagramAccounts(req, {
      store: acct.store, env, tenantId: () => currentTenant() ?? "local",
      browse: (t, id, op, classify) => withAccountBrowser(acct.browser, t, id, op, classify),
    }),
  };
  return { deps, ig, acct };
}

const read = (d: RestFacadeDeps, body: unknown, key = "hc_A", org = "org-a") => handleRest({
  method: "POST", path: `/v1/instagram/accounts/${FAKE_ACCOUNT_ID}/friendships`, body,
  headers: { authorization: `Bearer ${key}`, "x-hyperscale-org": org },
}, d);

describe("friendship status", () => {
  it("says, per user, whether they follow the account and whether it follows them", async () => {
    const { deps, ig } = setup();
    const res = await read(deps, { igUserIds: ["11", "22", "11"] });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      ok: true,
      statuses: [
        { igUserId: "11", followsViewer: true, followedByViewer: false },
        { igUserId: "22", followsViewer: false, followedByViewer: true },
      ],
      account: { health: "healthy", cooldownUntil: null },
    });
    expect(ig.calls).toHaveLength(1);
    expect(ig.calls[0]!.body).toBe("user_ids=11%2C22");
  });

  it("validates the ids: 1 to 25 numeric Instagram ids", async () => {
    const { deps, ig } = setup();
    expect((await read(deps, {})).status).toBe(400);
    expect((await read(deps, { igUserIds: [] })).status).toBe(400);
    expect((await read(deps, { igUserIds: ["abc"] })).status).toBe(400);
    expect((await read(deps, { igUserIds: Array.from({ length: 26 }, (_, i) => String(i + 1)) })).status).toBe(400);
    expect(ig.calls).toEqual([]);
  });

  it("answers UNREADABLE, never false, when a status is missing or not a boolean", async () => {
    const missing: FakeRoute = () => ({ status: 200, body: { status: "ok", friendship_statuses: { 11: { following: false, followed_by: true } } } });
    const notBool: FakeRoute = () => ({ status: 200, body: { status: "ok", friendship_statuses: {
      11: { following: false, followed_by: "yes" }, 22: { following: true, followed_by: false } } } });
    const noMap: FakeRoute = () => ({ status: 200, body: { status: "ok" } });
    for (const route of [missing, notBool, noMap]) {
      const { deps } = setup(route);
      expect((await read(deps, { igUserIds: ["11", "22"] })).json).toMatchObject({ ok: false, code: "UNREADABLE", retryable: true });
    }
  });

  it("cools the account for a day on a rate limit and says so", async () => {
    const limited: FakeRoute = () => ({ status: 400, body: { status: "fail", message: "Please wait a few minutes before you try again." } });
    const { deps, acct } = setup(limited);
    const out = (await read(deps, { igUserIds: ["11"] })).json as { retryAfterSec: number };
    expect(out).toMatchObject({ ok: false, code: "RATE_LIMITED", retryable: false, account: { health: "cooling" } });
    expect(out.retryAfterSec).toBeGreaterThan(86_000);
    expect(acct.row().cooldownUntil! - Date.now()).toBeGreaterThan(86_000_000);
  });

  it("does not let tenant B or org B read with org A's account", async () => {
    const { deps, ig } = setup();
    expect((await read(deps, { igUserIds: ["11"] }, "hc_B")).status).toBe(404);
    expect((await read(deps, { igUserIds: ["11"] }, "hc_A", "org-b")).status).toBe(404);
    expect(ig.calls).toEqual([]);
  });

  it("is off with the Instagram actions kill switch", async () => {
    const { deps, ig } = setup(ok, {});
    expect(await read(deps, { igUserIds: ["11"] })).toMatchObject({ status: 503, json: { code: "ACTIONS_DISABLED" } });
    expect(ig.calls).toEqual([]);
  });
});
