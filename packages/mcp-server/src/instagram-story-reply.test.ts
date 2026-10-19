/**
 * story_reply: type into the Story's own reply box and send, confirmed only by
 * Instagram's reply receipt for that Story inside the attempt window. Text is
 * capped at 200 characters before anything is stored or sent.
 */
import { describe, expect, it } from "vitest";
import { storyActions } from "./instagram-story-actions.js";
import { actionHarness, type FakeRoute } from "./instagram-web.fixtures.js";

const ROUTES: Record<string, FakeRoute> = { "GET /api/v1/feed/reels_media/?reel_ids=42": () => ({ status: 200, body: { status: "ok", reels: { 42: {
  id: "42", seen: 0, user: { pk: "42", username: "ann" }, items: [{ pk: "9001", taken_at: 1_700_000_000 }] } } } }) };
const SEEN = { data: { xdt_mark_story_reel_seen: { __typename: "XDTMarkSeenResponse" } } };
const BOX = 'textarea[placeholder^="Reply to ann"]';
const replied = (over: Record<string, unknown> = {}) => ({ data: { direct_story_share_reply_with_slide_message_response: {
  message_id: "mid.1", id: "item-1", timestamp_ms: String(Date.now()), ...over } } });
const TEXT = "x".repeat(200);
const reply = (text: unknown = TEXT) => ({ type: "story_reply", target: { igUserId: "42" }, storyId: "9001", text });

function setup(receipt: (() => unknown) | null = () => replied()) {
  const h = actionHarness(ROUTES, (browse) => storyActions(browse, { receiptMs: 300, gateMs: 50 }));
  const sent: string[] = [];
  h.ig.hooks.onGoto = () => h.ig.emit(SEEN);
  h.ig.elements[BOX] = [{ onClick: () => {} }];
  h.ig.elements['button, [role="button"]'] = [{ text: "Send", onClick: () => { sent.push(h.ig.typed.join("")); if (receipt) h.ig.emit(receipt()); } }];
  return { ...h, sent };
}

describe("story_reply", () => {
  it("types the reply into the Story's own box, sends it once, and confirms on the reply receipt", async () => {
    const h = setup();
    console.log("DBG", JSON.stringify((await setup().act(reply())).json));
    for (const text of ["x".repeat(201), "  ", "hi\nthere", undefined]) console.log("DBG2", JSON.stringify(text)?.slice(0,20), (await setup().act(reply(text))).status);
    expect((await h.act(reply())).json).toMatchObject({ ok: true, status: "confirmed",
      receipt: { mutation: "IGDirectStoryShareReplyMutation", messageId: "mid.1" } });
    expect(h.sent).toEqual([TEXT]);
  });

  it("refuses text over 200 characters, empty text or line breaks before storing anything", async () => {
    const h = setup();
    const { text: _, ...noText } = reply();
    for (const [i, body] of [reply("x".repeat(201)), reply("  "), reply("hi\nthere"), noText].entries()) {
      expect((await h.act(body, `k${i}`)).status).toBe(400);
    }
    expect(h.receipts.rows.size).toBe(0);
    expect(h.ig.calls).toEqual([]);
  });

  it("does not accept a receipt from before the attempt or for another Story", async () => {
    expect((await setup(() => replied({ timestamp_ms: "1600000000000" })).act(reply())).json).toMatchObject({ code: "UNCERTAIN" });
    expect((await setup(() => ({ data: { direct_story_share_reply_with_slide_message_response: {
      ...replied().data.direct_story_share_reply_with_slide_message_response, media_id: "7777" } } })).act(reply())).json).toMatchObject({ code: "UNCERTAIN" });
  });

  it("is UNCERTAIN without a receipt, and the same key never sends again", async () => {
    const h = setup(null);
    expect((await h.act(reply())).json).toEqual({ ok: false, status: "uncertain", code: "UNCERTAIN", retryable: false });
    await h.act(reply());
    expect(h.sent).toHaveLength(1);
  });

  it("sends nothing when the reply box is missing", async () => {
    const h = setup();
    delete h.ig.elements[BOX];
    expect((await h.act(reply())).json).toMatchObject({ ok: false, status: "failed", code: "UNREADABLE" });
    expect(h.sent).toEqual([]);
  });

  it("does not let tenant B reply with org A's account", async () => {
    const h = setup();
    expect((await h.act(reply(), "k1", "hc_B")).status).toBe(404);
    expect(h.sent).toEqual([]);
  });
});
