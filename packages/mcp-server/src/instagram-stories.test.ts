/**
 * POST /v1/instagram/accounts/:id/stories: a target's live Stories, read as the
 * org's own account WITHOUT marking them seen. Instagram is a fake network; the
 * real route, parser and withAccountBrowser run, and every request is recorded.
 */
import { describe, expect, it } from "vitest";
import { handleRest, type RestFacadeDeps } from "./rest-facade.js";
import { handleInstagramAccounts } from "./instagram-accounts.js";
import { withAccountBrowser } from "./account-browser.js";
import { currentTenant } from "./tenant-context.js";
import { FAKE_ACCOUNT_ID, fakeAccount, fakeInstagramPage, type FakeCall, type FakeRoute } from "./instagram-web.fixtures.js";

const REELS = "GET /api/v1/feed/reels_media/?reel_ids=42";
const reel: FakeRoute = () => ({ status: 200, body: { status: "ok", reels: { 42: { id: "42", seen: 1_700_000_100, user: { pk: "42", username: "ann" }, items: [
  { pk: "9001", id: "9001_42", taken_at: 1_700_000_000, media_type: 1, caption: { text: "Sunday market" }, accessibility_caption: "Photo of a fruit stall",
    story_polls: [{ poll_sticker: { question: "Peaches or plums?" } }] },
  { pk: "9002", id: "9002_42", taken_at: 1_700_000_200, media_type: 2, caption: null },
] } } } });
const ROUTES: Record<string, FakeRoute> = { [REELS]: reel };

function setup(routes: Record<string, FakeRoute> = ROUTES) {
  const ig = fakeInstagramPage(routes);
  const acct = fakeAccount(ig.page);
  const deps: RestFacadeDeps = {
    resolveTenant: async (key) => (key === "hc_A" ? { tenantId: "A" } : key === "hc_B" ? { tenantId: "B" } : null),
    crawl: async () => ({}), search: async () => ({}), acquire: async () => ({}), openApiSpec: {},
    instagramDiscover: async () => ({ profile: {}, candidates: [], authenticated: false }),
    instagramAccounts: (req) => handleInstagramAccounts(req, {
      store: acct.store, env: { HYPERCRAWL_INSTAGRAM_ACTIONS: "1" }, tenantId: () => currentTenant() ?? "local",
      browse: (t, id, op, classify) => withAccountBrowser(acct.browser, t, id, op, classify),
    }),
  };
  return { deps, ig, acct };
}

const stories = (d: RestFacadeDeps, body: unknown, key = "hc_A", org = "org-a") => handleRest({
  method: "POST", path: `/v1/instagram/accounts/${FAKE_ACCOUNT_ID}/stories`, body,
  headers: { authorization: `Bearer ${key}`, "x-hyperscale-org": org },
}, d);

/** Nothing that could mark a Story seen: only GETs, and no seen endpoint or mutation. */
const readOnly = (calls: FakeCall[]) => calls.every((c) => c.method === "GET" && !/seen/i.test(c.path + (c.body ?? "")));

describe("Stories read", () => {
  it("lists live Stories with seen state and their text, and never marks them seen", async () => {
    const { deps, ig } = setup();
    const res = await stories(deps, { target: { igUserId: "42" } });
    expect(res.json).toMatchObject({ ok: true, target: { igUserId: "42", username: "ann" }, account: { health: "healthy" } });
    expect((res.json as { stories: unknown[] }).stories).toEqual([
      { storyId: "9001", mediaType: "image", takenAt: "2023-11-14T22:13:20.000Z", seen: true, caption: "Sunday market",
        accessibilityCaption: "Photo of a fruit stall", stickerText: "Peaches or plums?" },
      { storyId: "9002", mediaType: "video", takenAt: "2023-11-14T22:16:40.000Z", seen: false, caption: null, accessibilityCaption: null, stickerText: null },
    ]);
    expect(ig.calls).toHaveLength(1);
    expect(readOnly(ig.calls)).toBe(true);
  });

  it("resolves a username first, still read-only", async () => {
    const profile: FakeRoute = () => ({ status: 200, body: { status: "ok", data: { user: { id: "42", username: "ann", is_private: false } } } });
    const { deps, ig } = setup({ ...ROUTES, "GET /api/v1/users/web_profile_info/?username=ann": profile });
    expect(await stories(deps, { target: { username: "ann" } })).toMatchObject({ status: 200, json: { ok: true, target: { igUserId: "42" } } });
    expect(ig.calls.map((c) => c.path)).toEqual(["/api/v1/users/web_profile_info/?username=ann", "/api/v1/feed/reels_media/?reel_ids=42"]);
    expect(readOnly(ig.calls)).toBe(true);
  });

  it("answers an empty list only when Instagram says there is no reel", async () => {
    const none: FakeRoute = () => ({ status: 200, body: { status: "ok", reels: {} } });
    const { deps } = setup({ [REELS]: none });
    expect((await stories(deps, { target: { igUserId: "42" } })).json).toMatchObject({ ok: true, stories: [] });
  });

  it("calls a reel it cannot trust UNREADABLE instead of dropping items", async () => {
    const odd: FakeRoute = () => ({ status: 200, body: { status: "ok", reels: { 42: { user: { pk: "42" }, items: [{ pk: "9001" }] } } } });
    const { deps } = setup({ [REELS]: odd });
    expect((await stories(deps, { target: { igUserId: "42" } })).json).toMatchObject({ ok: false, code: "UNREADABLE" });
  });

  it("marks the account logged out when Instagram asks for a login", async () => {
    const out: FakeRoute = () => ({ status: 401, body: { require_login: true } });
    const { deps, acct } = setup({ [REELS]: out });
    expect((await stories(deps, { target: { igUserId: "42" } })).json).toMatchObject({ ok: false, code: "LOGIN_REQUIRED" });
    expect(acct.row().health).toBe("unverified");
  });

  it("validates the target", async () => {
    const { deps } = setup();
    expect((await stories(deps, { target: {} })).status).toBe(400);
    expect((await stories(deps, { target: { igUserId: "4 2" } })).status).toBe(400);
  });

  it("does not let tenant B or org B read with org A's account", async () => {
    const { deps, ig } = setup();
    expect((await stories(deps, { target: { igUserId: "42" } }, "hc_B")).status).toBe(404);
    expect((await stories(deps, { target: { igUserId: "42" } }, "hc_A", "org-b")).status).toBe(404);
    expect(ig.calls).toEqual([]);
  });
});
