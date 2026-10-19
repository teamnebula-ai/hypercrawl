/**
 * follow and unfollow: the profile's own Follow / Following controls, confirmed
 * only by Instagram's friendship receipt for that exact user. A relationship
 * that already holds is ALREADY_DONE with nothing sent.
 */
import { describe, expect, it } from "vitest";
import { friendshipActions } from "./instagram-friendship-actions.js";
import { actionHarness, type FakeRoute } from "./instagram-web.fixtures.js";

const profile = (over: Record<string, unknown> = {}): FakeRoute => () => ({ status: 200, body: { status: "ok", data: { user: {
  id: "42", username: "ann", is_private: false, followed_by_viewer: false, ...over } } } });
const PROFILE = "GET /api/v1/users/web_profile_info/?username=ann";
const HEADER = 'main header button, main header [role="button"]';
const DIALOG = '[role="dialog"] button, [role="dialog"] [role="button"]';
const created = (fs: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({ data: { xdt_create_friendship: {
  id: "42", username: "ann", friendship_status: { following: true, outgoing_request: false, ...fs }, ...over } } });
const destroyed = { data: { xdt_destroy_friendship: { id: "42", username: "ann", friendship_status: { following: false, outgoing_request: false } } } };
const follow = { type: "follow", target: { igUserId: "42", username: "ann" } };
const unfollow = { ...follow, type: "unfollow" };

function setup(route: FakeRoute = profile()) {
  const h = actionHarness({ [PROFILE]: route }, (browse) => friendshipActions(browse, { receiptMs: 300 }));
  const clicks: string[] = [];
  const header = (text: string, onClick: () => void) => { h.ig.elements[HEADER] = [{ text, onClick: () => { clicks.push(text); onClick(); } }]; };
  return { ...h, clicks, header };
}

describe("follow", () => {
  it("clicks the profile's Follow button once and confirms on the friendship receipt", async () => {
    const h = setup();
    h.header("Follow", () => h.ig.emit(created()));
    expect((await h.act(follow)).json).toMatchObject({ ok: true, status: "confirmed", receipt: { mutation: "usePolarisFollowMutation" } });
    expect(h.clicks).toEqual(["Follow"]);
    expect(h.ig.navigations).toEqual(["https://www.instagram.com/ann/"]);
  });

  it("says ALREADY_DONE for an account already followed, sending nothing", async () => {
    const h = setup(profile({ followed_by_viewer: true }));
    expect((await h.act(follow)).json).toMatchObject({ ok: true, status: "confirmed", code: "ALREADY_DONE" });
    expect(h.ig.navigations).toEqual([]);
  });

  it("skips a private profile and a handle that now belongs to someone else", async () => {
    expect((await setup(profile({ is_private: true })).act(follow)).json).toMatchObject({ status: "skipped", code: "TARGET_UNAVAILABLE" });
    expect((await setup(profile({ id: "99" })).act(follow)).json).toMatchObject({ status: "skipped", code: "TARGET_UNAVAILABLE" });
  });

  it("does not count a follow request or a receipt for another user as a follow", async () => {
    const pending = setup();
    pending.header("Follow", () => pending.ig.emit(created({ following: false, outgoing_request: true })));
    expect((await pending.act(follow)).json).toMatchObject({ code: "UNCERTAIN" });
    const other = setup();
    other.header("Follow", () => other.ig.emit(created({}, { username: "bob", id: "43" })));
    expect((await other.act(follow)).json).toMatchObject({ code: "UNCERTAIN" });
  });

  it("stops on a rate limit and rests the account", async () => {
    const h = setup();
    h.header("Follow", () => h.ig.emit({ status: "fail", message: "feedback_required", spam: true }, 400));
    expect((await h.act(follow)).json).toMatchObject({ ok: false, code: "RATE_LIMITED" });
    expect(h.acct.row().health).toBe("cooling");
  });

  it("sends nothing when the Follow control is missing", async () => {
    const h = setup();
    expect((await h.act(follow)).json).toMatchObject({ ok: false, status: "failed", code: "UNREADABLE" });
  });
});

describe("unfollow", () => {
  it("opens Following, clicks Unfollow in the dialog, and confirms on the receipt", async () => {
    const h = setup(profile({ followed_by_viewer: true }));
    h.header("Following", () => { h.ig.elements[DIALOG] = [{ text: "Unfollow", onClick: () => { h.clicks.push("Unfollow"); h.ig.emit(destroyed); } }]; });
    expect((await h.act(unfollow)).json).toMatchObject({ ok: true, status: "confirmed", receipt: { mutation: "usePolarisUnfollowMutation" } });
    expect(h.clicks).toEqual(["Following", "Unfollow"]);
  });

  it("says ALREADY_DONE when this account does not follow them", async () => {
    const h = setup();
    expect((await h.act(unfollow)).json).toMatchObject({ ok: true, code: "ALREADY_DONE" });
    expect(h.ig.navigations).toEqual([]);
  });
});

describe("friendship actions, shared rules", () => {
  it("needs the target's username to open the profile", async () => {
    expect((await setup().act({ type: "follow", target: { igUserId: "42" } })).status).toBe(400);
  });

  it("does not let tenant B or org B follow with org A's account", async () => {
    const h = setup();
    expect((await h.act(follow, "k1", "hc_B")).status).toBe(404);
    expect((await h.act(follow, "k2", "hc_A", "org-b")).status).toBe(404);
    expect(h.ig.calls).toEqual([]);
  });
});
