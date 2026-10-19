import { describe, it, expect } from "vitest";
import { accountPlatformForUrl, buildAccountBrowserCapture, noteCapture, traceAccountCaptures } from "./account-capture.js";

describe("accountPlatformForUrl", () => {
  it("maps account-backed hosts (www-stripped) to platform ids", () => {
    expect(accountPlatformForUrl("https://www.instagram.com/nasa/")).toBe("instagram");
    expect(accountPlatformForUrl("https://instagram.com/nasa")).toBe("instagram");
    expect(accountPlatformForUrl("https://x.com/nasa")).toBe("x");
    expect(accountPlatformForUrl("https://twitter.com/nasa")).toBe("x");
    expect(accountPlatformForUrl("https://www.facebook.com/nasa")).toBe("facebook");
    expect(accountPlatformForUrl("https://www.linkedin.com/in/x")).toBe("linkedin");
    // TikTok works anonymously but is enrollable + probe-verifiable, so a pooled
    // account is honored when one exists (falls back to anonymous otherwise).
    expect(accountPlatformForUrl("https://www.tiktok.com/@nasa")).toBe("tiktok");
  });
  it("returns null for unknown / non-account hosts", () => {
    expect(accountPlatformForUrl("https://example.com/x")).toBeNull();
    expect(accountPlatformForUrl("not a url")).toBeNull();
  });
});

describe("traceAccountCaptures", () => {
  const emptyPool = {
    env: {},
    tenantId: "t1",
    store: { listMeta: async () => [], getState: async () => null, markHealth: async () => {} },
  };

  it("reports an anonymous fallback as not authenticated", async () => {
    // The pool is empty, so the capture silently reads logged out. The trace
    // is how a caller learns that instead of trusting a 200.
    const capture = buildAccountBrowserCapture(emptyPool, async () => ({ user: { username: "a" } }));
    const traced = await traceAccountCaptures(() => capture("https://www.instagram.com/a/", "web_profile_info"));
    expect(traced.value).toEqual({ user: { username: "a" } });
    expect(traced.authenticated).toBe(false);
  });

  it("reports a call that made no capture as not authenticated", async () => {
    expect((await traceAccountCaptures(async () => 1)).authenticated).toBe(false);
  });

  it("reports authenticated only when every capture ran as an account", async () => {
    const both = await traceAccountCaptures(async () => { noteCapture("account"); noteCapture("anonymous"); });
    expect(both.authenticated).toBe(false);
    const signedIn = await traceAccountCaptures(async () => { noteCapture("account"); });
    expect(signedIn.authenticated).toBe(true);
  });
});
