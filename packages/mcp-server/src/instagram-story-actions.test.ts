/**
 * story_view and story_like: the Story viewer is opened in the account's page
 * and each write counts only when Instagram's own receipt for that Story comes
 * back (EngageMate's measured roots). No receipt is UNCERTAIN, never a retry.
 */
import { describe, expect, it } from "vitest";
import { storyActions } from "./instagram-story-actions.js";
import { actionHarness, type FakeRoute } from "./instagram-web.fixtures.js";

const reel = (item: Record<string, unknown> = {}, seen = 0): FakeRoute => () => ({ status: 200, body: { status: "ok", data: { reels_media: [{
  id: "42", seen, owner: { id: "42", username: "ann" }, items: [{ id: "9001", taken_at_timestamp: 1_700_000_000, is_video: false, viewer_has_liked: false, ...item }],
}] } } });
const ROUTES = { "GET /graphql/query/?query_hash=303a4ae99711322310f25250d988f3b7&variables=%7B%22reel_ids%22%3A%5B%2242%22%5D%2C%22precomposed_overlay%22%3Afalse%7D": reel() };
const SEEN = { data: { xdt_mark_story_reel_seen: { __typename: "XDTMarkSeenResponse" } } };
const LIKED = { data: { xig_send_story_like: { __typename: "XIGSendStoryLikeResponsePayload", media_id: "9001" } } };
const LIKE_BUTTON = 'svg[aria-label="Like"]';
const view = { type: "story_view", target: { igUserId: "42" }, storyId: "9001" };
const like = { ...view, type: "story_like" };

function setup(routes: Record<string, FakeRoute> = ROUTES) {
  const h = actionHarness(routes, (browse) => storyActions(browse, { receiptMs: 300, gateMs: 50 }));
  return h;
}

describe("story_view", () => {
  it("opens the Story and confirms on Instagram's Seen receipt", async () => {
    const h = setup();
    h.ig.hooks.onGoto = () => h.ig.emit(SEEN);
    expect((await h.act(view)).json).toMatchObject({ ok: true, status: "confirmed", receipt: { mutation: "PolarisStoriesV3SeenMutation" } });
    expect(h.ig.navigations).toEqual(["https://www.instagram.com/stories/ann/9001/"]);
  });

  it("clicks through Instagram's 'View story' gate when it shows one", async () => {
    const h = setup();
    h.ig.elements['button, [role="button"]'] = [{ text: "View story", onClick: () => h.ig.emit(SEEN) }];
    expect((await h.act(view)).json).toMatchObject({ ok: true, status: "confirmed" });
  });

  it("says ALREADY_DONE without opening a Story this account has seen", async () => {
    const h = setup({ "GET /graphql/query/?query_hash=303a4ae99711322310f25250d988f3b7&variables=%7B%22reel_ids%22%3A%5B%2242%22%5D%2C%22precomposed_overlay%22%3Afalse%7D": reel({}, 1_700_000_000) });
    expect((await h.act(view)).json).toMatchObject({ ok: true, status: "confirmed", code: "ALREADY_DONE" });
    expect(h.ig.navigations.some((u) => u.includes("/stories/"))).toBe(false);
  });

  it("is UNCERTAIN with no receipt, and the same key never opens the Story again", async () => {
    const h = setup();
    expect((await h.act(view)).json).toEqual({ ok: false, status: "uncertain", code: "UNCERTAIN", retryable: false });
    expect((await h.act(view)).json).toMatchObject({ code: "UNCERTAIN" });
    expect(h.ig.navigations.filter((u) => u.includes("/stories/"))).toHaveLength(1);
  });

  it("skips a Story that is no longer live without opening anything", async () => {
    const h = setup({ "GET /graphql/query/?query_hash=303a4ae99711322310f25250d988f3b7&variables=%7B%22reel_ids%22%3A%5B%2242%22%5D%2C%22precomposed_overlay%22%3Afalse%7D": reel({ id: "9002" }) });
    expect((await h.act(view)).json).toMatchObject({ ok: false, status: "skipped", code: "TARGET_UNAVAILABLE" });
    expect(h.ig.navigations.some((u) => u.includes("/stories/"))).toBe(false);
  });
});

describe("story_like", () => {
  it("views, clicks the one Like control, and confirms on the Like receipt for that Story", async () => {
    const h = setup();
    let clicks = 0;
    h.ig.hooks.onGoto = () => h.ig.emit(SEEN);
    h.ig.elements[LIKE_BUTTON] = [{ onClick: () => { clicks++; h.ig.emit(LIKED); } }];
    expect((await h.act(like)).json).toMatchObject({ ok: true, status: "confirmed", receipt: { mutation: "usePolarisStoriesV4LikeMutationLikeMutation" } });
    expect(clicks).toBe(1);
  });

  it("says ALREADY_DONE for a Story already liked", async () => {
    const h = setup({ "GET /graphql/query/?query_hash=303a4ae99711322310f25250d988f3b7&variables=%7B%22reel_ids%22%3A%5B%2242%22%5D%2C%22precomposed_overlay%22%3Afalse%7D": reel({ viewer_has_liked: true }) });
    expect((await h.act(like)).json).toMatchObject({ ok: true, code: "ALREADY_DONE" });
    expect(h.ig.navigations.some((u) => u.includes("/stories/"))).toBe(false);
  });

  it("does not accept a Like receipt for a different Story", async () => {
    const h = setup();
    h.ig.hooks.onGoto = () => h.ig.emit(SEEN);
    h.ig.elements[LIKE_BUTTON] = [{ onClick: () => h.ig.emit({ data: { xig_send_story_like: { ...LIKED.data.xig_send_story_like, media_id: "7777" } } }) }];
    expect((await h.act(like)).json).toMatchObject({ status: "uncertain", code: "UNCERTAIN" });
  });

  it("stops on Instagram's rate limit and rests the account for a day", async () => {
    const h = setup();
    h.ig.hooks.onGoto = () => h.ig.emit(SEEN);
    h.ig.elements[LIKE_BUTTON] = [{ onClick: () => h.ig.emit({ errors: [{ message: "Please wait a few minutes before you try again." }] }, 200) }];
    expect((await h.act(like)).json).toMatchObject({ ok: false, code: "RATE_LIMITED" });
    expect(h.acct.row().health).toBe("cooling");
  });

  it("refuses to click when the Like control is not exactly one, and never claims a like", async () => {
    const h = setup();
    h.ig.hooks.onGoto = () => h.ig.emit(SEEN);
    expect((await h.act(like)).json).toMatchObject({ ok: false, status: "failed", code: "UNREADABLE" });
  });
});

describe("Story actions, shared rules", () => {
  it("needs a storyId", async () => {
    expect((await setup().act({ type: "story_like", target: { igUserId: "42" } })).status).toBe(400);
  });

  it("does not let tenant B or org B act with org A's account", async () => {
    const h = setup();
    expect((await h.act(like, "k1", "hc_B")).status).toBe(404);
    expect((await h.act(like, "k2", "hc_A", "org-b")).status).toBe(404);
    expect(h.ig.calls).toEqual([]);
  });
});
