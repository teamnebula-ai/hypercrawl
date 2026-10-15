/**
 * One-tap Save: the popup adapts to the open tab, and Save captures that
 * site's login for HyperCrawl. chrome.cookies, storage and fetch are faked.
 */

import { describe, it, expect, vi } from "vitest";
import { siteView, allowSite, saveSite } from "./save-site.js";

const cookie = (over: Record<string, unknown> = {}) => ({
  name: "auth_token",
  value: "tok",
  domain: ".x.com",
  path: "/",
  expirationDate: 1_900_000_000,
  httpOnly: true,
  secure: true,
  sameSite: "no_restriction",
  ...over,
});

function fakeChrome(cookies: unknown[], stored: Record<string, unknown> = {}) {
  const state: Record<string, unknown> = { ...stored };
  return {
    state,
    cookies: { getAll: vi.fn(async () => cookies) },
    storage: {
      get: vi.fn(async (keys: string[]) => Object.fromEntries(keys.map(k => [k, state[k]]))),
      set: vi.fn(async (patch: Record<string, unknown>) => { Object.assign(state, patch); }),
    },
  };
}

describe("siteView", () => {
  it("names the open site on the Save button", () => {
    expect(siteView("x.com")).toMatchObject({ mode: "site", button: "Save x.com login", enabled: true });
  });

  it("keeps Save as the main button on LinkedIn, with Connect LinkedIn second and a shared-session note", () => {
    expect(siteView("linkedin.com", { hasServer: true })).toMatchObject({
      mode: "linkedin", button: "Save LinkedIn login", enabled: true, secondary: "Connect LinkedIn",
      hint: expect.stringMatching(/Chrome and the server share this LinkedIn session/),
    });
    expect(siteView("linkedin.com", { linkedinConnected: true, hasServer: true })).toMatchObject({ secondary: "Disconnect LinkedIn" });
    // No hosted server: Save cannot work, so it is off and says why.
    expect(siteView("linkedin.com")).toMatchObject({ button: "Save LinkedIn login", enabled: false, hint: expect.stringMatching(/Settings/) });
  });

  it("disables Save off the web", () => {
    expect(siteView(null)).toMatchObject({ mode: "none", enabled: false });
  });

  it("shows when the site was last saved", () => {
    const now = Date.parse("2026-10-13T22:30:00Z");
    const view = siteView("x.com", { savedAt: { "x.com": now - 5 * 60_000 }, now });
    expect(view.hint).toMatch(/Last saved 5 min ago/);
  });
});

describe("allowSite", () => {
  it("adds the site once and never adds LinkedIn", () => {
    expect(allowSite(["github.com"], "x.com")).toEqual(["github.com", "x.com"]);
    expect(allowSite(["x.com"], "x.com")).toEqual(["x.com"]);
    expect(allowSite(undefined, "x.com")).toEqual(["x.com"]);
    expect(() => allowSite([], "www.linkedin.com")).toThrow(/LinkedIn/);
  });
});

describe("saveSite", () => {
  it("allows the site for the local bridge when no server is set", async () => {
    const c = fakeChrome([cookie()], { allow: ["github.com"] });
    const fetchFn = vi.fn();
    const out = await saveSite({ cookiesApi: c.cookies, storage: c.storage, tabUrl: "https://x.com/home", domain: "x.com", fetchFn, now: 1 });
    expect(c.state.allow).toEqual(["github.com", "x.com"]);
    expect((c.state.savedAt as Record<string, number>)["x.com"]).toBe(1);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(out.message).toMatch(/x\.com/);
    expect(out.message).toMatch(/local/i);
  });

  it("also sends the login to the configured server", async () => {
    const c = fakeChrome([cookie()], { serverUrl: "https://crawl.example.com", apiKey: "hc_test" });
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ saved: { domain: "x.com", cookieCount: 1, droppedOversized: [] } }), { status: 200 }));
    const out = await saveSite({ cookiesApi: c.cookies, storage: c.storage, tabUrl: "https://x.com/home", domain: "x.com", fetchFn });
    expect(fetchFn).toHaveBeenCalledWith("https://crawl.example.com/v1/sessions", expect.objectContaining({ method: "POST" }));
    expect(out.message).toMatch(/Saved 1 cookie for x\.com/);
    expect(c.state.allow).toEqual(["x.com"]);
  });

  it("fails loudly and changes nothing when the site has no cookies", async () => {
    const c = fakeChrome([], { allow: [] });
    await expect(saveSite({ cookiesApi: c.cookies, storage: c.storage, tabUrl: "https://x.com/", domain: "x.com" }))
      .rejects.toThrow(/Sign in to x\.com first/);
    expect(c.state.allow).toEqual([]);
  });

  it("does not record a save when the server refuses it", async () => {
    const c = fakeChrome([cookie()], { serverUrl: "https://crawl.example.com", apiKey: "bad" });
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ error: "invalid key" }), { status: 401 }));
    await expect(saveSite({ cookiesApi: c.cookies, storage: c.storage, tabUrl: "https://x.com/", domain: "x.com", fetchFn }))
      .rejects.toThrow(/401/);
    expect(c.state.savedAt).toBeUndefined();
  });

  it("refuses LinkedIn", async () => {
    const c = fakeChrome([cookie({ domain: ".linkedin.com" })]);
    await expect(saveSite({ cookiesApi: c.cookies, storage: c.storage, tabUrl: "https://www.linkedin.com/feed", domain: "linkedin.com" }))
      .rejects.toThrow(/LinkedIn/);
    expect(c.state.allow).toBeUndefined();
  });
});
