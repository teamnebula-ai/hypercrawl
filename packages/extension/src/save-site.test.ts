/**
 * One-tap Save: the popup adapts to the open tab, and Save captures that
 * site's login for HyperCrawl. chrome.cookies, storage and fetch are faked.
 */

import { describe, it, expect, vi } from "vitest";
import { siteView, allowSite, saveSite, collectSiteStorage, readTabStorage } from "./save-site.js";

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
  it("names the open site on the Save button once a server is set", () => {
    expect(siteView("x.com", { hasServer: true })).toMatchObject({ mode: "site", button: "Save x.com login", enabled: true });
  });

  it("disables Save and says why when the extension is not paired to a server", () => {
    expect(siteView("facebook.com")).toMatchObject({
      enabled: false,
      hint: expect.stringMatching(/Not paired/),
    });
  });

  it("keeps Save as the main button on LinkedIn, with Connect LinkedIn second and a shared-session note", () => {
    expect(siteView("linkedin.com", { hasServer: true })).toMatchObject({
      mode: "linkedin", button: "Save LinkedIn login", enabled: true, secondary: "Connect LinkedIn",
      hint: expect.stringMatching(/Chrome, the server and HyperCrawl on this Mac share this LinkedIn session/),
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
    const view = siteView("x.com", { hasServer: true, savedAt: { "x.com": now - 5 * 60_000 }, now });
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

const verified = (saved: Record<string, unknown>) => ({ saved, verify: { ok: true, method: "live" } });

describe("saveSite", () => {
  it("does not save locally or upload when no server is paired", async () => {
    const c = fakeChrome([cookie()], { allow: ["github.com"] });
    const fetchFn = vi.fn();
    await expect(saveSite({ cookiesApi: c.cookies, storage: c.storage, tabUrl: "https://x.com/home", domain: "x.com", fetchFn, now: 1 }))
      .rejects.toThrow(/Not paired/);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(c.state.allow).toEqual(["github.com"]);
    expect(c.state.savedAt).toBeUndefined();
  });

  it("uploads the login and shows that the server verified it", async () => {
    const c = fakeChrome([cookie()], { serverUrl: "https://crawl.example.com", apiKey: "hc_test" });
    const fetchFn = vi.fn(async () => new Response(JSON.stringify(verified({ domain: "x.com", cookieCount: 1, droppedOversized: [] })), { status: 200 }));
    const out = await saveSite({ cookiesApi: c.cookies, storage: c.storage, tabUrl: "https://x.com/home", domain: "x.com", fetchFn });
    expect(fetchFn).toHaveBeenCalledWith("https://crawl.example.com/v1/sessions", expect.objectContaining({ method: "POST" }));
    expect(out.message).toMatch(/Synced and verified: 1 cookie for x\.com/);
    expect(c.state.allow).toEqual(["x.com"]);
  });

  it("shows a verify failure and records nothing when the server did not confirm the login", async () => {
    const c = fakeChrome([cookie()], { serverUrl: "https://crawl.example.com", apiKey: "hc_test" });
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      saved: { domain: "x.com", cookieCount: 1, droppedOversized: [] },
      verify: { ok: false, reason: "the server did not confirm the login" },
    }), { status: 200 }));
    await expect(saveSite({ cookiesApi: c.cookies, storage: c.storage, tabUrl: "https://x.com/home", domain: "x.com", fetchFn }))
      .rejects.toThrow(/Verify failed/);
    expect(c.state.savedAt).toBeUndefined();
    expect(c.state.allow).toBeUndefined();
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
      .rejects.toThrow(/Wrong account or API key/);
    expect(c.state.savedAt).toBeUndefined();
  });

  it("refuses LinkedIn", async () => {
    const c = fakeChrome([cookie({ domain: ".linkedin.com" })]);
    await expect(saveSite({ cookiesApi: c.cookies, storage: c.storage, tabUrl: "https://www.linkedin.com/feed", domain: "linkedin.com" }))
      .rejects.toThrow(/LinkedIn/);
    expect(c.state.allow).toBeUndefined();
  });
});

describe("saveSite: what goes to the server's browser profile", () => {
  const ok = (saved: Record<string, unknown>) => vi.fn(async () => new Response(JSON.stringify(verified(saved)), { status: 200 }));

  it("sends Chrome's user agent and the site's localStorage with the cookies, and names the profile", async () => {
    const c = fakeChrome([cookie()], { serverUrl: "https://crawl.example.com", apiKey: "hc_test" });
    const fetchFn = ok({ domain: "x.com", cookieCount: 1, droppedOversized: [], profile: { account: "42", storedIn: "server-site-profile" } });
    const storage = [{ origin: "https://x.com", localStorage: [{ name: "k", value: "v" }] }];
    const out = await saveSite({ cookiesApi: c.cookies, storage: c.storage, tabUrl: "https://x.com/home", domain: "x.com", fetchFn, userAgent: "UA/1.0 test agent", localStorage: storage });
    const body = JSON.parse((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).toMatchObject({ domain: "x.com", userAgent: "UA/1.0 test agent", localStorage: storage });
    expect(out.message).toMatch(/Synced and verified/);
    expect(out.message).toMatch(/its own browser profile/);
  });

  it("leaves localStorage out of the request when there is none", async () => {
    const c = fakeChrome([cookie()], { serverUrl: "https://crawl.example.com", apiKey: "hc_test" });
    const fetchFn = ok({ domain: "x.com", cookieCount: 1, droppedOversized: [] });
    await saveSite({ cookiesApi: c.cookies, storage: c.storage, tabUrl: "https://x.com/", domain: "x.com", fetchFn, localStorage: [] });
    expect(JSON.parse((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).not.toHaveProperty("localStorage");
  });
});

describe("collectSiteStorage", () => {
  const frame = (origin: string, items: Array<{ name: string; value: string }>, frameId = 0) => ({ frameId, result: { origin, items } });

  it("reads the top frame in the ISOLATED world and keeps only the site's own https origin", async () => {
    const executeScript = vi.fn(async () => [frame("https://x.com", [{ name: "a", value: "1" }]), frame("https://ads.example", [{ name: "t", value: "x" }], 3)]);
    const out = await collectSiteStorage({ scripting: { executeScript }, tabId: 7, domain: "x.com" });
    expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: 7 }, world: "ISOLATED", func: readTabStorage }));
    expect(out).toEqual([{ origin: "https://x.com", localStorage: [{ name: "a", value: "1" }] }]);
    const foreign = vi.fn(async () => [frame("https://evil.com", [{ name: "a", value: "1" }])]);
    expect(await collectSiteStorage({ scripting: { executeScript: foreign }, tabId: 7, domain: "x.com" })).toEqual([]);
  });

  it("caps keys and bytes, skipping values that would not fit", async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ name: `k${i}`, value: "v" }));
    const big = [{ name: "huge", value: "x".repeat(300_000) }, { name: "small", value: "s" }];
    const run = (items: Array<{ name: string; value: string }>) =>
      collectSiteStorage({ scripting: { executeScript: vi.fn(async () => [frame("https://x.com", items)]) }, tabId: 1, domain: "x.com" });
    expect((await run(many))[0]!.localStorage).toHaveLength(200);
    expect((await run(big))[0]!.localStorage).toEqual([{ name: "small", value: "s" }]);
  });

  it("returns nothing without the scripting permission or when the page cannot be read", async () => {
    expect(await collectSiteStorage({ scripting: undefined, tabId: 1, domain: "x.com" })).toEqual([]);
    const fails = vi.fn(async () => { throw new Error("Cannot access contents of the page"); });
    expect(await collectSiteStorage({ scripting: { executeScript: fails }, tabId: 1, domain: "x.com" })).toEqual([]);
  });
});

describe("Save with the account pool option", () => {
  const serverChrome = () => fakeChrome([cookie()], { serverUrl: "https://hc.example.com", apiKey: "hc_key" });
  const okFetch = (pool?: unknown) => vi.fn(async (_url: string, _init: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () => ({ saved: { domain: "x.com", cookieCount: 1, droppedOversized: [] }, verify: { ok: true, method: "live" }, ...(pool ? { pool } : {}) }),
    text: async () => "",
  }));

  it("tells the server to enroll the login only when the option is checked", async () => {
    const chrome = serverChrome();
    const fetchFn = okFetch({ platform: "x", label: "acct-1" });
    await saveSite({ cookiesApi: chrome.cookies, storage: chrome.storage, tabUrl: "https://x.com/home", domain: "x.com", fetchFn: fetchFn as never, now: 1 });
    const sent = JSON.parse(String(fetchFn.mock.calls[0]![1].body));
    expect(sent.enrollPool).toBeUndefined();

    const chrome2 = serverChrome();
    const fetchFn2 = okFetch({ platform: "x", label: "acct-1" });
    const r = await saveSite({ cookiesApi: chrome2.cookies, storage: chrome2.storage, tabUrl: "https://x.com/home", domain: "x.com", fetchFn: fetchFn2 as never, now: 1, enrollPool: true });
    const sent2 = JSON.parse(String(fetchFn2.mock.calls[0]![1].body));
    expect(sent2.enrollPool).toBe(true);
    expect(r.message).toMatch(/account pool as acct-1/);
  });

  it("offers the pool option only on sites that have an account pool", () => {
    expect(siteView("x.com", { hasServer: true })).toMatchObject({ poolOption: true });
    expect(siteView("instagram.com", { hasServer: true })).toMatchObject({ poolOption: true });
    expect(siteView("example.com", { hasServer: true })).toMatchObject({ poolOption: false });
    expect(siteView("linkedin.com", { hasServer: true })).toMatchObject({ poolOption: false });
  });
});
