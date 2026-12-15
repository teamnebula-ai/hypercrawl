import { describe, it, expect, vi } from "vitest";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Cookie } from "@hypercrawl/bridge";
import { GuidedLoginStore, handleLiveRequest, viewerHtml, type OpenedBrowser } from "./guided-login.js";
import { LoginAttemptLimiter, LoginLimitError } from "./account-proxy.js";

const TOKEN = "t".repeat(43);

function fakeBrowser(jar: Cookie[]) {
  const page = {
    goto: vi.fn<OpenedBrowser["page"]["goto"]>(async () => {}),
    screenshot: vi.fn(async () => new Uint8Array([0xff, 0xd8])),
    mouse: { click: vi.fn(async () => {}) },
    keyboard: { type: vi.fn(async () => {}), press: vi.fn(async () => {}) },
    evaluate: vi.fn(async () => {}),
  };
  const browser: OpenedBrowser = { page, cookies: async () => jar, close: vi.fn(async () => {}) };
  return { browser, page };
}

function setup(now = { t: 0 }) {
  const jar: Cookie[] = [{ name: "guest_id", value: "g", domain: ".x.com", path: "/" }];
  const { browser, page } = fakeBrowser(jar);
  const save = vi.fn(async () => {});
  const open = vi.fn(async () => browser);
  const store = new GuidedLoginStore({
    open, save, resolveProxy: () => "http://u:p@proxy:1", publicBaseUrl: "https://hc.example",
    now: () => now.t, token: () => TOKEN, pollMs: 60_000,
  });
  return { store, jar, browser, page, save, open, now };
}

function req(url: string, method = "GET", body?: unknown): IncomingMessage {
  const r = Readable.from(body ? [JSON.stringify(body)] : []) as unknown as IncomingMessage;
  Object.assign(r, { url, method });
  return r;
}

function res() {
  const out = { statusCode: 0, headers: {} as Record<string, string>, body: undefined as unknown };
  const r = {
    set statusCode(v: number) { out.statusCode = v; },
    setHeader: (k: string, v: string) => { out.headers[k] = v; },
    end: (b: unknown) => { out.body = b; },
  } as unknown as ServerResponse;
  return { r, out };
}

describe("guided login", () => {
  it("opens the platform login through a sticky proxy and returns a private live link", async () => {
    const { store, open, page } = setup();
    const started = await store.start({ platform: "twitter", label: "alice", tenantId: "local" });
    expect(open).toHaveBeenCalledWith("http://u:p@proxy:1", expect.objectContaining({ id: "local:x:alice" }));
    expect(page.goto).toHaveBeenCalledWith("https://x.com/i/flow/login");
    expect(started).toMatchObject({ platform: "x", state: "waiting", liveUrl: `https://hc.example/live/${TOKEN}` });
  });

  it("saves only once the login cookie appears, with the proxy the login used", async () => {
    const { store, jar, save, browser } = setup();
    await store.start({ platform: "x", label: "shawn", tenantId: "local" });
    const login = store.live(TOKEN)!;
    await store.check(login, "http://u:p@proxy:1");
    expect(save).not.toHaveBeenCalled();
    jar.push({ name: "auth_token", value: "secret", domain: ".x.com", path: "/" },
             { name: "other", value: "z", domain: ".example.com", path: "/" });
    await store.check(login, "http://u:p@proxy:1");
    await store.check(login, "http://u:p@proxy:1");
    expect(save).toHaveBeenCalledTimes(1);
    const arg = (save.mock.calls[0] as unknown as [{ cookies: Cookie[]; proxyUrl: string; tenantId: string }])[0];
    expect(arg.proxyUrl).toBe("http://u:p@proxy:1");
    expect(arg.tenantId).toBe("local");
    expect(arg.cookies.map((c) => c.name)).toEqual(["guest_id", "auth_token"]);
    expect(store.status(TOKEN)?.state).toBe("saved");
    expect(browser.close).toHaveBeenCalled();
  });

  it("expires after ten minutes and closes the browser", async () => {
    const { store, now, browser, save } = setup();
    await store.start({ platform: "x", label: "shawn", tenantId: "local" });
    now.t = 10 * 60_000 + 1;
    expect(store.live(TOKEN)).toBeUndefined();
    await Promise.resolve();
    expect(store.status(TOKEN)?.state).toBe("expired");
    expect(browser.close).toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("reports a failed save instead of claiming success", async () => {
    const { store, jar, save } = setup();
    save.mockRejectedValueOnce(new Error("db down"));
    await store.start({ platform: "x", label: "shawn", tenantId: "local" });
    jar.push({ name: "auth_token", value: "s", domain: "x.com", path: "/" });
    await store.check(store.live(TOKEN)!, undefined);
    expect(store.status(TOKEN)).toMatchObject({ state: "failed", detail: expect.stringContaining("db down") });
  });

  it("refuses unknown platforms and caps concurrent logins", async () => {
    const { store } = setup();
    await expect(store.start({ platform: "myspace", label: "a", tenantId: "local" })).rejects.toThrow(/no guided login/);
    let n = 0;
    const many = new GuidedLoginStore({
      open: async () => fakeBrowser([]).browser, save: async () => {}, resolveProxy: () => "http://p:1",
      token: () => `${"k".repeat(40)}${n++}`, pollMs: 60_000,
    });
    await many.start({ platform: "x", label: "a", tenantId: "local" });
    await many.start({ platform: "x", label: "b", tenantId: "local" });
    await expect(many.start({ platform: "x", label: "c", tenantId: "local" })).rejects.toThrow(/already open/);
    await many.closeAll();
  });
});

describe("guided login exits and retries", () => {
  it("asks for the account's own exit and refuses to log in without one", async () => {
    const resolveProxy = vi.fn(() => undefined as string | undefined);
    const open = vi.fn(async () => fakeBrowser([]).browser);
    const store = new GuidedLoginStore({ open, save: async () => {}, resolveProxy, token: () => TOKEN, pollMs: 60_000 });
    await expect(store.start({ platform: "x", label: "reader-1", tenantId: "local" })).rejects.toThrow(/no residential proxy/);
    expect(resolveProxy).toHaveBeenCalledWith({ tenantId: "local", platform: "x", label: "reader-1" });
    expect(open).not.toHaveBeenCalled();
  });

  it("caps login attempts per account so retries cannot get it locked", async () => {
    let n = 0;
    const store = new GuidedLoginStore({
      open: async () => fakeBrowser([]).browser, save: async () => {}, resolveProxy: () => "http://p:1",
      token: () => `${"r".repeat(40)}${n++}`, pollMs: 60_000, now: () => 0,
    });
    for (let i = 0; i < 3; i++) {
      await store.start({ platform: "x", label: "shawn", tenantId: "local" });
      await store.closeAll();
    }
    await expect(store.start({ platform: "x", label: "shawn", tenantId: "local" })).rejects.toThrow(/3 login attempts/);
    await expect(store.start({ platform: "x", label: "reader-1", tenantId: "local" })).resolves.toMatchObject({ state: "waiting" });
    await store.closeAll();
  });
});

describe("live view", () => {
  it("ignores paths outside /live", async () => {
    const { store } = setup();
    expect(await handleLiveRequest(store, req("/v1/health"), res().r)).toBe(false);
  });

  it("404s an unknown token without opening anything", async () => {
    const { store } = setup();
    const { r, out } = res();
    expect(await handleLiveRequest(store, req(`/live/${"z".repeat(43)}/frame`), r)).toBe(true);
    expect(out.statusCode).toBe(404);
  });

  it("serves the viewer and frames, and forwards only allowed input", async () => {
    const { store, page } = setup();
    await store.start({ platform: "x", label: "shawn", tenantId: "local" });
    let { r, out } = res();
    await handleLiveRequest(store, req(`/live/${TOKEN}`), r);
    expect(out.statusCode).toBe(200);
    expect(out.headers["x-frame-options"]).toBe("DENY");
    ({ r, out } = res());
    await handleLiveRequest(store, req(`/live/${TOKEN}/frame`), r);
    expect(out.headers["content-type"]).toBe("image/jpeg");
    ({ r, out } = res());
    await handleLiveRequest(store, req(`/live/${TOKEN}/input`, "POST", { type: "click", x: 10, y: 20 }), r);
    expect(page.mouse.click).toHaveBeenCalledWith(10, 20);
    ({ r, out } = res());
    await handleLiveRequest(store, req(`/live/${TOKEN}/input`, "POST", { type: "key", key: "F12" }), r);
    expect(out.statusCode).toBe(400);
    expect(page.keyboard.press).not.toHaveBeenCalled();
  });
});


describe("viewer page", () => {
  const html = viewerHtml("x");

  it("types through a real text box, so paste, password managers and phone keyboards work", () => {
    expect(html).toMatch(/<input id="t"[^>]*autocomplete="on"/);
    expect(html).toContain('id="hide"');
    for (const key of ["Enter", "Tab", "Backspace"]) expect(html).toContain(`data-k="${key}"`);
  });

  it("sends every input through one ordered queue instead of racing per-key requests", () => {
    expect(html).toContain("q=q.then(");
    expect(html).not.toContain("addEventListener('keydown',e=>{if(e.metaKey");
  });
});

describe("guided login for one named account", () => {
  it("passes the account id through to the save", async () => {
    const { store, jar, save } = setup();
    await store.start({ platform: "instagram", label: "hs:org-a:dm-1", tenantId: "A", accountId: "acc-1" });
    jar.push({ name: "sessionid", value: "s", domain: ".instagram.com", path: "/" });
    await store.check(store.live(TOKEN)!, "http://u:p@proxy:1");
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ accountId: "acc-1", tenantId: "A" }));
  });

  it("only reports a login's status to the tenant that started it", async () => {
    const { store } = setup();
    await store.start({ platform: "instagram", label: "hs:org-a:dm-1", tenantId: "A", accountId: "acc-1" });
    expect(store.statusFor(TOKEN, "A")).toMatchObject({ state: "waiting", label: "hs:org-a:dm-1" });
    expect(store.statusFor(TOKEN, "B")).toBeUndefined();
  });

  it("throws a LoginLimitError on the fourth attempt in an hour", async () => {
    const limiter = new LoginAttemptLimiter();
    for (let i = 0; i < 3; i++) limiter.take("k", 0);
    expect(() => limiter.take("k", 0)).toThrow(LoginLimitError);
  });
});

describe("guided login for LinkedIn into the tenant's server profile", () => {
  function linkedInSetup(now = { t: 0 }) {
    const jar: Cookie[] = [{ name: "bcookie", value: "b", domain: ".linkedin.com", path: "/" }];
    const { browser, page } = fakeBrowser(jar);
    const profileClose = vi.fn(async () => {});
    const profileOpen = vi.fn(async (_tenantId: string, _opts: unknown) => ({ browser, proxyUrl: "http://u:p@sticky:1", close: profileClose }));
    const open = vi.fn(); const resolveProxy = vi.fn(); const save = vi.fn(async () => {});
    const store = new GuidedLoginStore({
      open, resolveProxy, save, linkedInProfile: { open: profileOpen }, publicBaseUrl: "https://hc.example",
      now: () => now.t, token: () => TOKEN, pollMs: 60_000,
    });
    return { store, jar, page, profileOpen, profileClose, open, resolveProxy, save, now };
  }

  it("opens the tenant's persistent profile (not a throwaway browser) at the LinkedIn login page", async () => {
    const { store, page, profileOpen, open, resolveProxy } = linkedInSetup();
    const started = await store.start({ platform: "LinkedIn", label: "shawn", tenantId: "A" });
    expect(profileOpen).toHaveBeenCalledWith("A", { mode: "login", headless: false, wait: false });
    expect(open).not.toHaveBeenCalled();
    expect(resolveProxy).not.toHaveBeenCalled();
    expect(page.goto).toHaveBeenCalledWith("https://www.linkedin.com/login");
    expect(started).toMatchObject({ platform: "linkedin", state: "waiting", liveUrl: `https://hc.example/live/${TOKEN}` });
  });

  it("finishes on li_at without exporting or pooling a single cookie", async () => {
    const { store, jar, save, profileClose } = linkedInSetup();
    await store.start({ platform: "linkedin", label: "shawn", tenantId: "A" });
    const login = store.live(TOKEN)!;
    await store.check(login, "http://u:p@sticky:1");
    expect(store.status(TOKEN)?.state).toBe("waiting");
    jar.push({ name: "li_at", value: "secret", domain: ".www.linkedin.com", path: "/" });
    await store.check(login, "http://u:p@sticky:1");
    await store.check(login, "http://u:p@sticky:1");
    expect(save).not.toHaveBeenCalled();
    const status = store.status(TOKEN)!;
    expect(status.state).toBe("saved");
    expect(status.detail).toMatch(/no cookies were exported/);
    expect(JSON.stringify(status)).not.toContain("secret");
    expect(profileClose).toHaveBeenCalledTimes(1);
  });

  it("closes and unlocks the profile when the login expires", async () => {
    const { store, profileClose, now } = linkedInSetup();
    await store.start({ platform: "linkedin", label: "shawn", tenantId: "A" });
    now.t = 11 * 60_000;
    expect(store.live(TOKEN)).toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    expect(profileClose).toHaveBeenCalledTimes(1);
  });

  it("keeps a tenant's LinkedIn login private to that tenant", async () => {
    const { store, profileOpen } = linkedInSetup();
    await store.start({ platform: "linkedin", label: "b-user", tenantId: "B" });
    expect(profileOpen.mock.calls[0]![0]).toBe("B");
    expect(store.statusFor(TOKEN, "B")).toMatchObject({ platform: "linkedin" });
    expect(store.statusFor(TOKEN, "A")).toBeUndefined();
  });

  it("stays refused without a server LinkedIn profile directory, and for a REST org account", async () => {
    const plain = setup();
    await expect(plain.store.start({ platform: "linkedin", label: "x", tenantId: "A" })).rejects.toThrow(/HYPERCRAWL_LINKEDIN_PROFILE_DIR/);
    expect(plain.open).not.toHaveBeenCalled();
    const { store, profileOpen } = linkedInSetup();
    await expect(store.start({ platform: "linkedin", label: "x", tenantId: "A", accountId: "acc-1" })).rejects.toThrow(/not enabled/);
    expect(profileOpen).not.toHaveBeenCalled();
  });
});

describe("Instagram verification window", () => {
  it("keeps the owner login available through SMS delays, then expires at thirty minutes", async () => {
    const now = { t: 0 };
    const { store, browser } = setup(now);
    const started = await store.start({ platform: "instagram", label: "owner", tenantId: "A" });
    expect(started.expiresAt).toBe(new Date(30 * 60_000).toISOString());
    now.t = 11 * 60_000;
    expect(store.live(TOKEN)).toBeDefined();
    now.t = 30 * 60_000 + 1;
    expect(store.live(TOKEN)).toBeUndefined();
    await Promise.resolve();
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(store.status(TOKEN)?.state).toBe("expired");
  });
});

describe("guided login navigation errors", () => {
  it("closes a rate-limited page without returning a live login or retrying", async () => {
    const { store, page, browser, save } = setup();
    page.goto.mockResolvedValueOnce({ status: () => 429, headers: () => ({ "retry-after": "120" }) });
    await expect(store.start({ platform: "instagram", label: "owner", tenantId: "A" }))
      .rejects.toMatchObject({ name: "LoginPageHttpError", status: 429, retryAfterSec: 120 });
    expect(page.goto).toHaveBeenCalledTimes(1);
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(store.live(TOKEN)).toBeUndefined();
    expect(store.status(TOKEN)?.state).toBe("failed");
    expect(save).not.toHaveBeenCalled();
  });

  it.each([401, 403, 500, 503])("refuses an HTTP %i error document", async (status) => {
    const { store, page, browser } = setup();
    page.goto.mockResolvedValueOnce({ status: () => status });
    await expect(store.start({ platform: "instagram", label: "owner", tenantId: "A" }))
      .rejects.toMatchObject({ name: "LoginPageHttpError", status });
    expect(store.live(TOKEN)).toBeUndefined();
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it.each(["bad", "-20", "Infinity", "99999999999999999999"])("ignores invalid Retry-After %s", async (value) => {
    const { store, page } = setup();
    page.goto.mockResolvedValueOnce({ status: () => 429, headers: () => ({ "retry-after": value }) });
    await expect(store.start({ platform: "instagram", label: "owner", tenantId: "A" }))
      .rejects.toMatchObject({ status: 429, retryAfterSec: undefined });
  });

  it("preserves an HTTP-date Retry-After", async () => {
    const { store, page } = setup();
    page.goto.mockResolvedValueOnce({ status: () => 429, headers: () => ({ "retry-after": new Date(120000).toUTCString() }) });
    await expect(store.start({ platform: "instagram", label: "owner", tenantId: "A" }))
      .rejects.toMatchObject({ status: 429, retryAfterSec: 120 });
  });

  it("still serves a successful login form", async () => {
    const { store, page } = setup();
    page.goto.mockResolvedValueOnce({ status: () => 200 });
    await expect(store.start({ platform: "instagram", label: "owner", tenantId: "A" }))
      .resolves.toMatchObject({ state: "waiting" });
    expect(page.goto).toHaveBeenCalledTimes(1);
    await store.closeAll();
  });
});
