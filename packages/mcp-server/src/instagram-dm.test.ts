/**
 * dm: EngageMate's direct_v2 transport. The inbox must name this account as
 * the viewer before anything is sent; the send must return ids; and the
 * message counts only when the thread, read back, holds that exact item from
 * this account to that one recipient.
 */
import { describe, expect, it } from "vitest";
import { dmActions } from "./instagram-dm.js";
import { actionHarness, type FakeCall, type FakeRoute } from "./instagram-web.fixtures.js";
import { configureInstagramRequestClock } from "./instagram-web.js";

const INBOX = "GET /api/v1/direct_v2/inbox/?limit=1";
const SEND = "POST /api/v1/direct_v2/threads/broadcast/text/";
const THREAD = "GET /api/v1/direct_v2/threads/555/?limit=20";
const TEXT = "Loved your market Story";
const inbox = (pk: unknown = "77"): FakeRoute => () => ({ status: 200, body: { status: "ok", viewer: { pk, username: "acme" } } });
const sent: FakeRoute = () => ({ status: 200, body: { status: "ok", payload: { item_id: "888", thread_id: "555", client_context: "c" } } });
const thread = (item: Record<string, unknown> = {}, users: unknown[] = [{ pk: "42" }]): FakeRoute => () => ({ status: 200, body: { status: "ok", thread: {
  thread_id: "555", is_group: false, users, items: [{ item_id: "888", user_id: 77, item_type: "text", text: TEXT, ...item }] } } });
const ROUTES = { [INBOX]: inbox(), [SEND]: sent, [THREAD]: thread() };
const dm = (over: Record<string, unknown> = {}) => ({ type: "dm", target: { igUserId: "42" }, text: TEXT, ...over });
const sends = (calls: FakeCall[]) => calls.filter((c) => c.method === "POST");

const setup = (routes: Record<string, FakeRoute> = ROUTES) => actionHarness(routes, (browse) => dmActions(browse));

describe("dm", () => {
  it("checks the inbox viewer, sends once, and confirms by reading the message back", async () => {
    const h = setup();
    expect((await h.act(dm())).json).toMatchObject({ ok: true, status: "confirmed", receipt: { itemId: "888", threadId: "555" } });
    expect(h.ig.calls.map((c) => `${c.method} ${c.path}`)).toEqual([INBOX, SEND, THREAD]);
    const form = new URLSearchParams(sends(h.ig.calls)[0]!.body!);
    expect(form.get("recipient_users")).toBe('[["42"]]');
    expect(form.get("text")).toBe(TEXT);
    expect(form.get("action")).toBe("send_item");
  });

  it("sends nothing when the inbox says another account is logged in, and frees the key", async () => {
    const h = setup({ ...ROUTES, [INBOX]: inbox("99") });
    expect((await h.act(dm())).json).toMatchObject({ ok: false, code: "LOGIN_REQUIRED" });
    expect(sends(h.ig.calls)).toEqual([]);
    expect(h.receipts.rows.size).toBe(0);
  });

  it("releases the key when pacing defers before the POST has been attempted", async () => {
    let now = 1_000;
    const h = setup({ ...ROUTES, [INBOX]: (call) => { now = 31_000; return inbox()(call); } });
    configureInstagramRequestClock(h.ig.page, { now: () => now, sleep: async (ms) => { now += ms; } });
    expect((await h.act(dm())).json).toMatchObject({ ok: false, code: "ACCOUNT_BUSY", retryable: true });
    expect(sends(h.ig.calls)).toHaveLength(0);
    expect(h.receipts.rows.size).toBe(0);
    expect(h.acct.row().health).toBe("healthy");
  });

  it("keeps the key uncertain when the budget expires after the POST", async () => {
    let now = 1_000;
    const h = setup({ ...ROUTES, [SEND]: (call) => { now = 31_000; return sent(call); } });
    configureInstagramRequestClock(h.ig.page, { now: () => now, sleep: async (ms) => { now += ms; } });
    expect((await h.act(dm())).json).toEqual({ ok: false, status: "uncertain", code: "UNCERTAIN", retryable: false });
    await h.act(dm());
    expect(sends(h.ig.calls)).toHaveLength(1);
    expect(h.receipts.rows.size).toBe(1);
  });

  it("is UNCERTAIN when the readback does not show that exact message, and never resends", async () => {
    for (const bad of [thread({ text: "something else" }), thread({ user_id: 5 }), thread({}, [{ pk: "42" }, { pk: "43" }])]) {
      const h = setup({ ...ROUTES, [THREAD]: bad });
      expect((await h.act(dm())).json).toEqual({ ok: false, status: "uncertain", code: "UNCERTAIN", retryable: false });
      await h.act(dm());
      expect(sends(h.ig.calls)).toHaveLength(1);
    }
  });

  it("is UNCERTAIN when the send answers without ids", async () => {
    const h = setup({ ...ROUTES, [SEND]: () => ({ status: 200, body: { status: "ok", payload: {} } }) });
    expect((await h.act(dm())).json).toMatchObject({ code: "UNCERTAIN" });
  });

  it("reports Instagram refusing the send as that code, not as sent", async () => {
    const h = setup({ ...ROUTES, [SEND]: () => ({ status: 400, body: { status: "fail", message: "feedback_required", spam: true } }) });
    expect((await h.act(dm())).json).toMatchObject({ ok: false, code: "RATE_LIMITED" });
    expect(h.acct.row().health).toBe("cooling");
  });

  it("needs a numeric recipient id and one line of text up to 1000 characters", async () => {
    const h = setup();
    for (const [i, body] of [dm({ target: { username: "ann" } }), dm({ text: "x".repeat(1001) }), dm({ text: "a\nb" })].entries()) {
      expect((await h.act(body, `k${i}`)).status).toBe(400);
    }
    expect(h.ig.calls).toEqual([]);
  });

  it("does not let tenant B or org B message with org A's account", async () => {
    const h = setup();
    expect((await h.act(dm(), "k1", "hc_B")).status).toBe(404);
    expect((await h.act(dm(), "k2", "hc_A", "org-b")).status).toBe(404);
    expect(h.ig.calls).toEqual([]);
  });
});
