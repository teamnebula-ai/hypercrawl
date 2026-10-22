/**
 * executor(): how one Instagram write runs as an account. A refusal before
 * anything was sent is marked notAttempted (the key is released upstream); a
 * failure after the write fired is UNCERTAIN; a confirmed write stays
 * confirmed even if the page then shows a login wall. Real withAccountBrowser
 * over an in-memory account.
 */
import { describe, expect, it } from "vitest";
import { withAccountBrowser } from "./account-browser.js";
import { executor, type Browse } from "./instagram-executors.js";
import { fakeAccount, fakeInstagramPage } from "./instagram-web.fixtures.js";
import type { ActionOutcome, ActionRequest } from "./instagram-actions.js";
import { InstagramRequestDeferredError } from "./instagram-web.js";

const LIKE: ActionRequest = { type: "story_like", target: { igUserId: "42" }, storyId: "9001" };
const CONFIRMED: ActionOutcome = { ok: true, status: "confirmed", receipt: { mutation: "m", at: "t" } };

function setup() {
  const ig = fakeInstagramPage({});
  const acct = fakeAccount(ig.page);
  const browse: Browse = (t, id, op, classify) => withAccountBrowser(acct.browser, t, id, op, classify);
  return { ig, acct, browse, run: (write: Parameters<typeof executor>[1]) => executor(browse, write)("A", acct.row(), LIKE) };
}

describe("executor", () => {
  it("marks a busy account as not attempted", async () => {
    const s = setup();
    s.acct.browser.lock = async () => ({ busy: true });
    expect(await s.run(async () => CONFIRMED)).toEqual({ ok: false, status: "failed", code: "ACCOUNT_BUSY", retryable: true, notAttempted: true });
  });

  it("keeps a local budget deferral before sending retryable without changing account health", async () => {
    const s = setup();
    expect(await s.run(async () => { throw new InstagramRequestDeferredError(); }))
      .toEqual({ ok: false, status: "failed", code: "ACCOUNT_BUSY", retryAfterSec: 10, retryable: true, notAttempted: true });
    expect(s.acct.row().health).toBe("healthy");
    expect(s.acct.row().cooldownUntil).toBeUndefined();
  });

  it("never makes a deferral retryable after an external write has fired", async () => {
    const s = setup();
    expect(await s.run(async (_p, _a, fired) => { fired(); throw new InstagramRequestDeferredError(); }))
      .toEqual({ ok: false, status: "uncertain", code: "UNCERTAIN", retryable: false });
  });

  it("marks a cooling account as not attempted, with the wait", async () => {
    const s = setup();
    const row = s.acct.row();
    s.acct.browser.store.get = async () => ({ ...row, cooldownUntil: Date.now() + 60_000 });
    expect(await s.run(async () => CONFIRMED)).toMatchObject({ code: "RATE_LIMITED", notAttempted: true, retryAfterSec: 60 });
  });

  it("calls a failure before the write fired PROXY_ERROR, not attempted", async () => {
    const s = setup();
    expect(await s.run(async () => { throw new Error("navigation timeout"); }))
      .toEqual({ ok: false, status: "failed", code: "PROXY_ERROR", retryable: true, notAttempted: true });
  });

  it("calls a failure after the write fired UNCERTAIN, never not-attempted", async () => {
    const s = setup();
    expect(await s.run(async (_page, _action, fired) => { fired(); throw new Error("receipt wait crashed"); }))
      .toEqual({ ok: false, status: "uncertain", code: "UNCERTAIN", retryable: false });
  });

  it("keeps a confirmed write confirmed when the page then shows a login wall", async () => {
    const s = setup();
    s.ig.page.content = async () => '<a href="/accounts/login/">Log in</a>';
    expect(await s.run(async (_p, _a, fired) => { fired(); return CONFIRMED; })).toEqual(CONFIRMED);
    expect(s.acct.row().health).toBe("unverified");
  });

  it("rests the account for a day when the write is rate limited", async () => {
    const s = setup();
    await s.run(async (_p, _a, fired) => { fired(); return { ok: false, status: "failed", code: "RATE_LIMITED", retryable: false }; });
    expect(s.acct.row().cooldownUntil! - Date.now()).toBeGreaterThan(86_000_000);
  });
});
