/** withAccountBrowser: one account, one browser at a time, its own exit, never logged out. */
import { describe, it, expect, vi } from "vitest";
import { withAccountBrowser, type AccountBrowserDeps } from "./account-browser.js";
import { InstagramRequestDeferredError } from "./instagram-web.js";

const ACCOUNT = { id: "acc-1", platform: "instagram", label: "hs:org-a:dm-1", externalOrgId: "org-a", health: "healthy" as const, proxyUrl: "http://u-s1:pw@proxy:1" };
const SESSION = { cookies: [{ name: "sessionid", value: "s" }, { name: "ds_user_id", value: "77" }], origins: [] };

function setup(over: { account?: object | null; session?: object | null; url?: string; html?: string; jar?: object[] } = {}) {
  const page = { url: () => over.url ?? "https://www.instagram.com/", content: async () => over.html ?? "<main>feed</main>" };
  const close = vi.fn(async () => {});
  const held = new Set<string>();
  const deps: AccountBrowserDeps = {
    store: {
      get: async () => (over.account === undefined ? ACCOUNT : over.account) as never,
      getSession: async () => (over.session === undefined ? SESSION : over.session) as never,
      markVerified: vi.fn(async () => {}),
      markLoginRequired: vi.fn(async () => {}),
      refreshSession: vi.fn(async () => 1),
    },
    lock: async (key, fn) => {
      if (held.has(key)) return { busy: true };
      held.add(key);
      try { return { busy: false, value: await fn() }; } finally { held.delete(key); }
    },
    open: vi.fn(async () => ({ page, close, cookies: async () => (over.jar ?? [{ name: "sessionid", value: "rotated" }]) as never })),
    now: () => 1_000,
  };
  return { deps, close };
}

describe("withAccountBrowser", () => {
  it("opens the stored session through the account's own exit and records success", async () => {
    const { deps, close } = setup();
    const out = await withAccountBrowser(deps, "A", "acc-1", async () => "read", () => "ok");
    expect(out).toEqual({ ok: true, value: "read" });
    expect(deps.open).toHaveBeenCalledWith({ proxy: ACCOUNT.proxyUrl, storageState: SESSION, identity: expect.objectContaining({ id: `A:instagram:${ACCOUNT.label}` }) });
    expect(deps.store.markVerified).toHaveBeenCalledWith("A", "acc-1", expect.objectContaining({ ok: true, platformUserId: "77" }));
    expect(close).toHaveBeenCalled();
  });

  it("returns ACCOUNT_BUSY while another call holds the account", async () => {
    const { deps } = setup();
    let inner: unknown;
    await withAccountBrowser(deps, "A", "acc-1", async () => {
      inner = await withAccountBrowser(deps, "A", "acc-1", async () => "second", () => "ok");
      return "first";
    }, () => "ok");
    expect(inner).toEqual({ ok: false, code: "ACCOUNT_BUSY" });
  });

  it("uses the durable last success to defer even a fresh process before opening a browser", async () => {
    const recent = { ...ACCOUNT, lastOkAt: 1_000 };
    for (let i = 0; i < 8; i++) {
      const { deps } = setup({ account: recent });
      expect(await withAccountBrowser(deps, "A", "acc-1", async () => "read", () => "ok"))
        .toEqual({ ok: false, code: "ACCOUNT_BUSY", retryAfterSec: 10 });
      expect(deps.open).not.toHaveBeenCalled();
      expect(deps.store.markVerified).not.toHaveBeenCalled();
    }
    const { deps } = setup({ account: recent });
    deps.now = () => 11_000;
    expect(await withAccountBrowser(deps, "A", "acc-1", async () => "read", () => "ok")).toEqual({ ok: true, value: "read" });
  });

  it("preserves refreshed session cookies without changing health on local read deferral", async () => {
    const { deps, close } = setup();
    expect(await withAccountBrowser(deps, "A", "acc-1", async () => { throw new InstagramRequestDeferredError(); }, () => "ok"))
      .toEqual({ ok: false, code: "ACCOUNT_BUSY", retryAfterSec: 10 });
    expect(deps.store.refreshSession).toHaveBeenCalledWith("A", "acc-1", { cookies: [{ name: "sessionid", value: "rotated" }], origins: [] });
    expect(deps.store.markVerified).not.toHaveBeenCalled();
    expect(deps.store.markLoginRequired).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it("returns LOGIN_REQUIRED without opening a browser when there is no session", async () => {
    const { deps } = setup({ session: { cookies: [], origins: [] } });
    expect(await withAccountBrowser(deps, "A", "acc-1", async () => 1, () => "ok")).toEqual({ ok: false, code: "LOGIN_REQUIRED" });
    expect(deps.open).not.toHaveBeenCalled();
  });

  it("refuses an account with no pinned exit instead of using a shared one", async () => {
    const { deps } = setup({ account: { ...ACCOUNT, proxyUrl: undefined } });
    expect(await withAccountBrowser(deps, "A", "acc-1", async () => 1, () => "ok")).toEqual({ ok: false, code: "PROXY_ERROR" });
    expect(deps.open).not.toHaveBeenCalled();
  });

  it("refuses an account that is cooling down", async () => {
    const { deps } = setup({ account: { ...ACCOUNT, health: "cooling", cooldownUntil: 5_000 } });
    expect(await withAccountBrowser(deps, "A", "acc-1", async () => 1, () => "ok"))
      .toEqual({ ok: false, code: "RATE_LIMITED", retryAfterSec: 4 });
  });

  it("treats a 200 page with Instagram login links as LOGIN_REQUIRED", async () => {
    const { deps } = setup({ html: '<a href="/accounts/login/?next=%2F">Log in</a>' });
    expect(await withAccountBrowser(deps, "A", "acc-1", async () => "data", () => "ok")).toEqual({ ok: false, code: "LOGIN_REQUIRED" });
    expect(deps.store.markLoginRequired).toHaveBeenCalledWith("A", "acc-1");
    expect(deps.store.markVerified).not.toHaveBeenCalled();
  });

  it("returns ACCOUNT_NOT_FOUND for an id outside the tenant", async () => {
    const { deps } = setup({ account: null });
    expect(await withAccountBrowser(deps, "B", "acc-1", async () => 1, () => "ok")).toEqual({ ok: false, code: "ACCOUNT_NOT_FOUND" });
  });

  it("writes the browser's refreshed cookies back after each use", async () => {
    const { deps } = setup();
    await withAccountBrowser(deps, "A", "acc-1", async () => "read", () => "ok");
    expect(deps.store.refreshSession).toHaveBeenCalledWith("A", "acc-1", { cookies: [{ name: "sessionid", value: "rotated" }], origins: [] });
  });

  it("keeps the stored session when the browser's jar has lost its sessionid", async () => {
    const { deps } = setup({ jar: [{ name: "csrftoken", value: "c" }] });
    await withAccountBrowser(deps, "A", "acc-1", async () => "read", () => "ok");
    expect(deps.store.refreshSession).not.toHaveBeenCalled();
  });

  it("records the username the op read for this session's own user id", async () => {
    const { deps } = setup();
    await withAccountBrowser(deps, "A", "acc-1", async () => ({ igUserId: "77", username: "acme" }), () => "ok", (v) => v);
    expect(deps.store.markVerified).toHaveBeenCalledWith("A", "acc-1", expect.objectContaining({ platformUsername: "acme", platformUserId: "77" }));
  });

  it("refuses to verify an identity different from the saved session's user id", async () => {
    const { deps } = setup();
    const out = await withAccountBrowser(deps, "A", "acc-1", async () => ({ igUserId: "88", username: "other" }), () => "ok", (v) => v);
    expect(out).toEqual({ ok: false, code: "LOGIN_REQUIRED" });
    expect(deps.store.markLoginRequired).toHaveBeenCalledWith("A", "acc-1");
    expect(deps.store.markVerified).not.toHaveBeenCalled();
    expect(deps.store.refreshSession).not.toHaveBeenCalled();
  });

  it("does not verify an identity when its saved jar has no user id", async () => {
    const { deps } = setup({ session: { cookies: [{ name: "sessionid", value: "s" }], origins: [] } });
    expect(await withAccountBrowser(deps, "A", "acc-1", async () => ({ igUserId: "77", username: "acme" }), () => "ok", (v) => v))
      .toEqual({ ok: false, code: "LOGIN_REQUIRED" });
    expect(deps.store.markVerified).not.toHaveBeenCalled();
  });

  it("cools the account for a day when the op reports an Instagram rate limit", async () => {
    const { deps } = setup();
    await withAccountBrowser(deps, "A", "acc-1", async () => "limited", () => "rate_limited");
    expect(deps.store.markVerified).toHaveBeenCalledWith("A", "acc-1", expect.objectContaining({ ok: false, cooldownMs: 86_400_000 }));
  });

  it("does not let generic login links erase an explicit upstream rate limit", async () => {
    const { deps } = setup({ html: '<a href="/accounts/login/">Log in</a>' });
    await withAccountBrowser(deps, "A", "acc-1", async () => "limited", () => "rate_limited");
    expect(deps.store.markVerified).toHaveBeenCalledWith("A", "acc-1", expect.objectContaining({ ok: false, cooldownMs: 86_400_000 }));
    expect(deps.store.markLoginRequired).not.toHaveBeenCalled();
  });

  it("marks the account logged out when the op reports a challenge or lost login", async () => {
    const { deps } = setup();
    expect(await withAccountBrowser(deps, "A", "acc-1", async () => "challenge", () => "login")).toEqual({ ok: true, value: "challenge" });
    expect(deps.store.markLoginRequired).toHaveBeenCalledWith("A", "acc-1");
    expect(deps.store.markVerified).not.toHaveBeenCalled();
  });
});
