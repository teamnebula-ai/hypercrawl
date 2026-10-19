/**
 * POST /v1/instagram/accounts/:id/followers: one page of a source account's
 * followers, read as the org's own account. Instagram is a fake network; the
 * real route, parser and withAccountBrowser run.
 */
import { describe, expect, it } from "vitest";
import { handleRest, type RestFacadeDeps } from "./rest-facade.js";
import { handleInstagramAccounts } from "./instagram-accounts.js";
import { withAccountBrowser } from "./account-browser.js";
import { currentTenant } from "./tenant-context.js";
import { FAKE_ACCOUNT_ID, fakeAccount, fakeInstagramPage, type FakeRoute } from "./instagram-web.fixtures.js";

const fresh = Math.floor(Date.now() / 1000) - 600;
const PROFILE = "GET /api/v1/users/web_profile_info/?username=acme_source";
const profile: FakeRoute = () => ({ status: 200, body: { status: "ok", data: { user: { id: "100", username: "acme_source", is_private: false, followed_by_viewer: false } } } });
const page1: FakeRoute = () => ({ status: 200, body: { status: "ok", has_more: true, next_max_id: "QVFE", users: [
  { pk: "1", username: "ann", is_private: false, latest_reel_media: fresh },
  { pk: 2, username: "bob", is_private: true, latest_reel_media: 0 },
] } });
const statuses: FakeRoute = () => ({ status: 200, body: { status: "ok", friendship_statuses: {
  1: { following: false, followed_by: true }, 2: { following: true, followed_by: false } } } });
const ROUTES = { [PROFILE]: profile, "GET /api/v1/friendships/100/followers/?count=25": page1, "POST /api/v1/friendships/show_many/": statuses };

function setup(routes: Record<string, FakeRoute> = ROUTES, env: Record<string, string> = { HYPERCRAWL_INSTAGRAM_ACTIONS: "1" }) {
  const ig = fakeInstagramPage(routes);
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

const harvest = (d: RestFacadeDeps, body: unknown, key = "hc_A", org = "org-a") => handleRest({
  method: "POST", path: `/v1/instagram/accounts/${FAKE_ACCOUNT_ID}/followers`, body,
  headers: { authorization: `Bearer ${key}`, "x-hyperscale-org": org },
}, d);

describe("follower harvest", () => {
  it("reads one page of followers with relationships, Story state and a cursor", async () => {
    const { deps, ig } = setup();
    const res = await harvest(deps, { source: { username: "acme_source" } });
    expect(res.status).toBe(200);
    const out = res.json as { ok: boolean; candidates: unknown[]; nextCursor: string; exhausted: boolean; account: unknown };
    expect(out).toMatchObject({ ok: true, source: { igUserId: "100" }, exhausted: false, account: { health: "healthy" } });
    expect(out.candidates).toEqual([
      { igUserId: "1", username: "ann", isPrivate: false, followsViewer: true, followedByViewer: false, hasStory: true },
      { igUserId: "2", username: "bob", isPrivate: true, followsViewer: false, followedByViewer: true, hasStory: false },
    ]);
    expect(out.nextCursor).toEqual(expect.any(String));
    expect(ig.calls.find((c) => c.method === "POST")!.body).toBe("user_ids=1%2C2");
  });

  it("follows the cursor to the next page without looking the source up again, and ends", async () => {
    const { deps } = setup();
    const { nextCursor } = (await harvest(deps, { source: { username: "acme_source" } })).json as { nextCursor: string };
    const last: FakeRoute = () => ({ status: 200, body: { status: "ok", has_more: false, users: [{ pk: "3", username: "cy" }] } });
    const next = setup({ ...ROUTES, "GET /api/v1/friendships/100/followers/?count=25&max_id=QVFE": last });
    const res = await harvest(next.deps, { source: { username: "acme_source" }, cursor: nextCursor });
    expect(res.json).toMatchObject({ ok: true, nextCursor: null, exhausted: true,
      candidates: [{ igUserId: "3", username: "cy", isPrivate: null, hasStory: null }] });
    expect(next.ig.calls.some((c) => c.path.startsWith("/api/v1/users/web_profile_info/"))).toBe(false);
  });

  it("refuses a cursor that was made for a different source or is not ours", async () => {
    const { deps } = setup();
    const { nextCursor } = (await harvest(deps, { source: { username: "acme_source" } })).json as { nextCursor: string };
    expect(await harvest(deps, { source: { igUserId: "999" }, cursor: nextCursor })).toMatchObject({ status: 400 });
    expect(await harvest(deps, { source: { igUserId: "100" }, cursor: "not-a-cursor" })).toMatchObject({ status: 400 });
  });

  it("validates the source and page size", async () => {
    const { deps } = setup();
    expect((await harvest(deps, { source: {} })).status).toBe(400);
    expect((await harvest(deps, { source: { username: "acme_source" }, pageSize: 51 })).status).toBe(400);
  });

  it("says TARGET_UNAVAILABLE for a private source this account does not follow", async () => {
    const priv: FakeRoute = () => ({ status: 200, body: { status: "ok", data: { user: { id: "100", username: "acme_source", is_private: true, followed_by_viewer: false } } } });
    const { deps, ig } = setup({ ...ROUTES, [PROFILE]: priv });
    expect((await harvest(deps, { source: { username: "acme_source" } })).json)
      .toMatchObject({ ok: false, code: "TARGET_UNAVAILABLE", retryable: false });
    expect(ig.calls.some((c) => c.path.includes("/followers/"))).toBe(false);
  });

  it("cools the account for a day on a rate limit and says so", async () => {
    const limited: FakeRoute = () => ({ status: 400, body: { status: "fail", message: "Please wait a few minutes before you try again." } });
    const { deps, acct } = setup({ ...ROUTES, "GET /api/v1/friendships/100/followers/?count=25": limited });
    const out = (await harvest(deps, { source: { username: "acme_source" } })).json as { code: string; retryAfterSec: number };
    expect(out).toMatchObject({ ok: false, code: "RATE_LIMITED", retryable: false, account: { health: "cooling" } });
    expect(out.retryAfterSec).toBeGreaterThan(86_000);
    expect(acct.row().cooldownUntil! - Date.now()).toBeGreaterThan(86_000_000);
  });

  it("fails loudly on a page it cannot read instead of returning no followers", async () => {
    const broken: FakeRoute = () => ({ status: 200, body: { status: "ok", has_more: true, users: [] } });
    const { deps } = setup({ ...ROUTES, "GET /api/v1/friendships/100/followers/?count=25": broken });
    expect((await harvest(deps, { source: { username: "acme_source" } })).json).toMatchObject({ ok: false, code: "UNREADABLE" });
  });

  it("does not let tenant B or org B harvest with org A's account", async () => {
    const { deps, ig } = setup();
    expect((await harvest(deps, { source: { username: "acme_source" } }, "hc_B")).status).toBe(404);
    expect((await harvest(deps, { source: { username: "acme_source" } }, "hc_A", "org-b")).status).toBe(404);
    expect(ig.calls).toEqual([]);
  });

  it("is off with the Instagram actions kill switch", async () => {
    const { deps, ig } = setup(ROUTES, {});
    expect(await harvest(deps, { source: { username: "acme_source" } })).toMatchObject({ status: 503, json: { code: "ACTIONS_DISABLED" } });
    expect(ig.calls).toEqual([]);
  });
});
