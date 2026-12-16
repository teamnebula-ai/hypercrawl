/**
 * "Save LinkedIn login": the one path allowed to read LinkedIn cookies, and
 * the background refresh that keeps the server's copy current.
 */

import { describe, it, expect, vi } from "vitest";
import { createLinkedInRefresher, linkedInLoginForMac, saveLinkedInLogin, REFRESH_MS } from "./linkedin-save.js";
import { collectSiteCookies, pushSession } from "./capture.js";

const UA = "Mozilla/5.0 (Macintosh) Chrome/141.0.0.0 Safari/537.36";
const li = (name: string, value = "v", domain = ".linkedin.com") => ({ name, value, domain, path: "/", secure: true, httpOnly: true, sameSite: "no_restriction" });

function fakeStorage(stored: Record<string, unknown> = {}) {
  const state: Record<string, unknown> = { ...stored };
  return {
    state,
    get: vi.fn(async (keys: string[]) => Object.fromEntries(keys.map(k => [k, state[k]]))),
    set: vi.fn(async (patch: Record<string, unknown>) => { Object.assign(state, patch); }),
  };
}

const ok = (saved: unknown) => vi.fn(async () => new Response(JSON.stringify({ saved }), { status: 200 }));
const server = { serverUrl: "https://hc.example.test", apiKey: "hc_fixture" };

describe("saveLinkedInLogin", () => {
  it("sends every linkedin.com cookie, li_a included, with Chrome's user agent, and remembers the save", async () => {
    const getAll = vi.fn(async () => [li("li_at"), li("li_a", "nav"), li("JSESSIONID", "\"ajax:1\"", ".www.linkedin.com"), li("bcookie")]);
    const storage = fakeStorage(server);
    const fetchFn = ok({ domain: "linkedin.com", cookieCount: 4, droppedOversized: [], storedIn: "server-linkedin-profile" });
    const { message } = await saveLinkedInLogin({ cookiesApi: { getAll }, storage, userAgent: UA, fetchFn, now: 1000 });
    expect(getAll).toHaveBeenCalledExactlyOnceWith({ domain: "linkedin.com" });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://hc.example.test/v1/sessions");
    const body = JSON.parse(init.body as string);
    expect(body.domain).toBe("linkedin.com");
    expect(body.userAgent).toBe(UA);
    expect(body.cookies.map((c: { name: string }) => c.name)).toEqual(["li_at", "li_a", "JSESSIONID", "bcookie"]);
    expect(message).toMatch(/Saved your LinkedIn login to the server/);
    expect(storage.state).toMatchObject({ linkedinSaved: true, linkedinRefreshAt: 1000, savedAt: { "linkedin.com": 1000 } });
    // LinkedIn is never put on the local bridge allowlist.
    expect(storage.state.allow).toBeUndefined();
  });

  it("refuses without a hosted server, or when Chrome is not signed in, and records nothing", async () => {
    const fetchFn = vi.fn();
    await expect(saveLinkedInLogin({ cookiesApi: { getAll: async () => [li("li_at")] }, storage: fakeStorage(), userAgent: UA, fetchFn }))
      .rejects.toThrow(/hosted server/);
    const storage = fakeStorage(server);
    await expect(saveLinkedInLogin({ cookiesApi: { getAll: async () => [li("bcookie")] }, storage, userAgent: UA, fetchFn }))
      .rejects.toThrow(/Sign in to LinkedIn/);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(storage.state.linkedinSaved).toBeUndefined();
  });

  it("drops anything that is not a LinkedIn cookie and shows the server's error", async () => {
    const storage = fakeStorage(server);
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ error: "LinkedIn did not accept this login" }), { status: 422 }));
    await expect(saveLinkedInLogin({ cookiesApi: { getAll: async () => [li("li_at"), li("sid", "x", ".evil-linkedin.com")] }, storage, userAgent: UA, fetchFn }))
      .rejects.toThrow(/422: LinkedIn did not accept/);
    const body = JSON.parse((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.cookies.map((c: { name: string }) => c.name)).toEqual(["li_at"]);
    expect(storage.state.linkedinSaved).toBeUndefined();
  });

  it("leaves the generic paths refusing LinkedIn", async () => {
    await expect(collectSiteCookies({ getAll: async () => [] }, "https://www.linkedin.com/feed/", "linkedin.com")).rejects.toThrow(/LinkedIn/);
    await expect(pushSession({ ...server, domain: "linkedin.com", cookies: [] })).rejects.toThrow(/LinkedIn/);
  });
});

describe("LinkedIn refresh on cookie change", () => {
  function setup(stored: Record<string, unknown>) {
    const storage = fakeStorage(stored);
    const send = vi.fn(async () => {});
    const schedule = vi.fn();
    let now = 100 * REFRESH_MS;
    const r = createLinkedInRefresher({ storage, send, schedule, now: () => now });
    const change = (name: string, removed = false, domain = ".linkedin.com") => ({ removed, cookie: { name, domain } });
    return { storage, send, schedule, r, change, advance: (ms: number) => { now += ms; }, now: () => now };
  }

  it("does nothing until the person has pressed Save LinkedIn login", async () => {
    const s = setup({});
    await s.r.onChanged(s.change("li_at"));
    expect(s.send).not.toHaveBeenCalled();
    expect(s.schedule).not.toHaveBeenCalled();
  });

  it("re-sends on an li_at or li_a change, ignoring removals and other cookies", async () => {
    const s = setup({ linkedinSaved: true, linkedinRefreshAt: 0 });
    await s.r.onChanged(s.change("bcookie"));
    await s.r.onChanged(s.change("li_at", true));
    await s.r.onChanged(s.change("li_at", false, ".example.com"));
    expect(s.send).not.toHaveBeenCalled();
    await s.r.onChanged(s.change("li_a"));
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(s.storage.state.linkedinRefreshAt).toBe(s.now());
  });

  it("sends at most once per 10 minutes and schedules one catch-up for changes in between", async () => {
    const s = setup({ linkedinSaved: true, linkedinRefreshAt: 0 });
    await s.r.onChanged(s.change("li_at"));
    const first = s.now();
    s.advance(60_000);
    await s.r.onChanged(s.change("li_at"));
    await s.r.onChanged(s.change("li_a"));
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(s.schedule).toHaveBeenCalledWith(first + REFRESH_MS);
    expect(REFRESH_MS).toBe(10 * 60_000);
    s.advance(REFRESH_MS);
    await s.r.flush();
    expect(s.send).toHaveBeenCalledTimes(2);
  });

  it("a catch-up after the person stopped saving sends nothing", async () => {
    const s = setup({ linkedinSaved: false, linkedinRefreshAt: 0 });
    await s.r.flush();
    expect(s.send).not.toHaveBeenCalled();
  });
});

describe("linkedInLoginForMac", () => {
  it("gives nothing, and reads no cookie, before Save LinkedIn login was pressed", async () => {
    const getAll = vi.fn(async () => [li("li_at")]);
    for (const stored of [{}, { linkedinSaved: "yes" }, { linkedinConnected: true, allow: ["linkedin.com"] }]) {
      await expect(linkedInLoginForMac({ cookiesApi: { getAll }, storage: fakeStorage(stored) })).rejects.toMatchObject({ code: "collector_not_enabled" });
    }
    expect(getAll).not.toHaveBeenCalled();
  });

  it("gives only the sign-in cookies after the save, and says when Chrome is signed out", async () => {
    const storage = fakeStorage({ linkedinSaved: true });
    const getAll = vi.fn(async () => [li("li_at"), li("li_a", "nav"), li("JSESSIONID", "\"ajax:1\"", ".www.linkedin.com"), li("UserMatchHistory"), li("li_at", "x", ".evil-linkedin.com")]);
    const cookies = await linkedInLoginForMac({ cookiesApi: { getAll }, storage });
    expect(cookies.map(c => [c.name, c.domain])).toEqual([["li_at", ".linkedin.com"], ["JSESSIONID", ".www.linkedin.com"]]);
    await expect(linkedInLoginForMac({ cookiesApi: { getAll: async () => [li("bcookie")] }, storage })).rejects.toMatchObject({ code: "collector_auth_required" });
  });
});
