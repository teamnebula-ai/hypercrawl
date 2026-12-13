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

const REELS = "GET /graphql/query/?query_hash=303a4ae99711322310f25250d988f3b7&variables=%7B%22reel_ids%22%3A%5B%2242%22%5D%2C%22precomposed_overlay%22%3Afalse%7D";
const reel: FakeRoute = () => ({ status: 200, body: { status: "ok", data: { reels_media: [{ id: "42", seen: 1_700_000_100, owner: { id: "42", username: "ann" }, items: [
  { id: "9001", taken_at_timestamp: 1_700_000_000, is_video: false, caption: { text: "Sunday market" }, accessibility_caption: "Photo of a fruit stall",
    story_polls: [{ poll_sticker: { question: "Peaches or plums?" } }] },
  { id: "9002", taken_at_timestamp: 1_700_000_200, is_video: true, caption: null },
] }] } } });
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
    const { deps, ig } = setup({ ...ROUTES, "GET /api/v1/users/web_profile_info/?username=ann": profile }); // review-gate:allow -- Instagram API URL fixture, not an operator filesystem path.
    expect(await stories(deps, { target: { username: "ann" } })).toMatchObject({ status: 200, json: { ok: true, target: { igUserId: "42" } } });
    expect(ig.calls.map((c) => c.path)).toEqual(["/api/v1/users/web_profile_info/?username=ann", "/graphql/query/?query_hash=303a4ae99711322310f25250d988f3b7&variables=%7B%22reel_ids%22%3A%5B%2242%22%5D%2C%22precomposed_overlay%22%3Afalse%7D"]); // review-gate:allow -- Instagram API URL fixture, not an operator filesystem path.
    expect(readOnly(ig.calls)).toBe(true);
  });

  it("answers an empty list only when Instagram says there is no reel", async () => {
    const none: FakeRoute = () => ({ status: 200, body: { status: "ok", data: { reels_media: [] } } });
    const { deps } = setup({ [REELS]: none });
    expect((await stories(deps, { target: { igUserId: "42" } })).json).toMatchObject({ ok: true, stories: [] });
  });

  it("calls a reel it cannot trust UNREADABLE instead of dropping items", async () => {
    const odd: FakeRoute = () => ({ status: 200, body: { status: "ok", data: { reels_media: [{ owner: { id: "42" }, items: [{ id: "9001" }] }] } } });
    const { deps } = setup({ [REELS]: odd });
    expect((await stories(deps, { target: { igUserId: "42" } })).json).toMatchObject({ ok: false, code: "UNREADABLE" });
  });

  it("keeps nullable seen and missing like evidence unknown", async () => {
    const { deps } = setup({ [REELS]: () => ({ status: 200, body: { status: "ok", data: { reels_media: [{
      owner: { id: "42", username: "ann" }, seen: null,
      items: [{ id: "9001", taken_at_timestamp: 1_700_000_000, is_video: false }],
    }] } } }) });
    expect((await stories(deps, { target: { igUserId: "42" } })).json).toMatchObject({ ok: true, stories: [{ seen: null, mediaType: "image" }] });
  });

  it("refuses malformed owners, partial errors and missing result lists without a legacy fallback", async () => {
    for (const body of [
      { status: "ok", data: {} },
      { status: "ok", data: { reels_media: [{ owner: { id: "43" }, items: [] }] } },
      { status: "ok", data: { reels_media: [] }, errors: [{ message: "incomplete data", path: ["reels_media"] }] },
    ]) {
      const { deps, ig } = setup({ [REELS]: () => ({ status: 200, body }) });
      expect((await stories(deps, { target: { igUserId: "42" } })).json).toMatchObject({ ok: false, code: "UNREADABLE" });
      expect(ig.calls).toHaveLength(1);
      expect(readOnly(ig.calls)).toBe(true);
    }
  });

  it("marks the account logged out when Instagram asks for a login", async () => {
    const out: FakeRoute = () => ({ status: 401, body: { require_login: true } });
    const { deps, acct } = setup({ [REELS]: out });
    expect((await stories(deps, { target: { igUserId: "42" } })).json).toMatchObject({ ok: false, code: "LOGIN_REQUIRED" });
    expect(acct.row().health).toBe("unverified");
  });

  it("retains a GraphQL authentication or rate refusal even with partial Story data", async () => {
    for (const [message, code] of [["login_required", "LOGIN_REQUIRED"], ["Please wait a few minutes before you try again.", "RATE_LIMITED"]]) {
      const { deps, ig } = setup({ [REELS]: () => ({ status: 200, body: { status: "ok", data: { reels_media: [] }, errors: [{ message }] } }) });
      expect((await stories(deps, { target: { igUserId: "42" } })).json).toMatchObject({ ok: false, code });
      expect(ig.calls).toHaveLength(1);
    }
  });

  it("accepts only exact failures of the two unused legacy fields, with valid Story identity", async () => {
    const body = { status: "ok", data: { reels_media: [{ owner: { id: "42", username: "ann" }, seen: null,
      items: [{ id: "9001", taken_at_timestamp: 1_700_000_000, is_video: false }] }] } };
    const errors = ["story_cta_url", "story_view_count"].map(field => ({ severity: "ERROR", path: ["reels_media", 0, "items", 0, field] }));
    const { deps } = setup({ [REELS]: () => ({ status: 200, body: { ...body, errors } }) });
    expect((await stories(deps, { target: { igUserId: "42" } })).json).toMatchObject({ ok: true, stories: [{ storyId: "9001", seen: null }] });
    const coded = setup({ [REELS]: () => ({ status: 200, body: { ...body, errors: [{ ...errors[0], code: "new_provider_error" }] } }) });
    expect((await stories(coded.deps, { target: { igUserId: "42" } })).json).toMatchObject({ ok: false, code: "UNREADABLE" });
    for (const path of [["reels_media", 0, "items", 0, "id"], ["reels_media", 0, "items", 0, "owner"], ["reels_media", 0, "items", 4, "story_cta_url"], ["reels_media", 0, "items", 0, "story_cta_url", "extra"]]) {
      const { deps } = setup({ [REELS]: () => ({ status: 200, body: { ...body, errors: [{ path }] } }) });
      expect((await stories(deps, { target: { igUserId: "42" } })).json).toMatchObject({ ok: false, code: "UNREADABLE" });
    }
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
