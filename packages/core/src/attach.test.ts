import { describe, expect, it, vi } from "vitest";
import { resolveCdpUrl, withDrivablePage } from "./browser.js";

describe("resolveCdpUrl", () => {
  it("prefers the explicit option", () => {
    expect(resolveCdpUrl("http://127.0.0.1:9222", { HYPERCRAWL_BROWSER_CDP: "http://other" })).toBe(
      "http://127.0.0.1:9222",
    );
  });

  it("falls back to the env var", () => {
    expect(resolveCdpUrl(undefined, { HYPERCRAWL_BROWSER_CDP: "http://127.0.0.1:9222" })).toBe(
      "http://127.0.0.1:9222",
    );
  });

  it("treats blank and whitespace as unset, so launching stays the default", () => {
    expect(resolveCdpUrl(undefined, {})).toBeUndefined();
    expect(resolveCdpUrl("   ", {})).toBeUndefined();
    expect(resolveCdpUrl(undefined, { HYPERCRAWL_BROWSER_CDP: "" })).toBeUndefined();
  });
});

/**
 * Fake browser standing in for one reached over CDP. `contexts()` returns the
 * profile's existing default context; `newContext()` would return an isolated
 * one that shares none of its cookies.
 */
function fakeAttached() {
  const page = { close: vi.fn(async () => {}), route: vi.fn(async () => {}) };
  const defaultContext = {
    _name: "default",
    addInitScript: vi.fn(async () => {}),
    addCookies: vi.fn(async () => {}),
    newPage: vi.fn(async () => page),
    close: vi.fn(async () => {}),
  };
  const browser = {
    contexts: vi.fn(() => [defaultContext]),
    newContext: vi.fn(async () => ({ _name: "isolated", addInitScript: vi.fn(), newPage: vi.fn(), close: vi.fn() })),
    close: vi.fn(async () => {}),
  };
  return { browser, defaultContext, page };
}

describe("withDrivablePage over CDP", () => {
  it("does not change the existing profile's device fingerprint", async () => {
    const { browser, defaultContext } = fakeAttached();
    const { close } = await withDrivablePage({
      cdpUrl: "http://127.0.0.1:9222", browserFactory: async () => browser,
    } as never);
    const scripts = defaultContext.addInitScript.mock.calls.flat().join("\n");
    expect(scripts).not.toContain("navigator");
    expect(scripts).not.toContain("WebGLRenderingContext");
    await close();
  });

  it("handles a dialog already dismissed by another CDP client", async () => {
    const { browser, defaultContext } = fakeAttached();
    const listeners = new Map<string, (dialog: unknown) => unknown>();
    Object.assign(defaultContext, { on: (name: string, fn: (dialog: unknown) => unknown) => listeners.set(name, fn) });
    const { close } = await withDrivablePage({
      cdpUrl: "http://127.0.0.1:9222", browserFactory: async () => browser,
    } as never);
    expect(listeners.has("dialog")).toBe(true);
    const dismiss = vi.fn(async () => { throw new Error("No dialog is showing"); });
    await listeners.get("dialog")!({ dismiss });
    expect(dismiss).toHaveBeenCalledOnce();
    await close();
  });

  it("reuses the profile's existing context instead of creating one", async () => {
    // The trap this guards: on a CDP-attached browser, newContext() opens an
    // isolated context with none of the profile's cookies. Using it would leave
    // the page signed out while every other signal said the attach worked —
    // which is the exact failure attaching was meant to avoid.
    const { browser, defaultContext } = fakeAttached();
    const { close } = await withDrivablePage({
      cdpUrl: "http://127.0.0.1:9222",
      browserFactory: async () => browser,
    } as never);

    expect(browser.contexts).toHaveBeenCalled();
    expect(browser.newContext).not.toHaveBeenCalled();
    expect(defaultContext.newPage).toHaveBeenCalled();
    await close();
  });

  it("closes only the tab it opened and never the person's browser", async () => {
    const { browser, defaultContext, page } = fakeAttached();
    const { close } = await withDrivablePage({
      cdpUrl: "http://127.0.0.1:9222",
      browserFactory: async () => browser,
    } as never);
    await close();

    expect(page.close).toHaveBeenCalled();
    // The default context is the user's session; tearing it down would sign
    // them out of every tab they had open.
    expect(defaultContext.close).not.toHaveBeenCalled();
  });

  it("keeps the attached profile login instead of importing saved cookies", async () => {
    const { browser, defaultContext } = fakeAttached();
    const cookies = [{
      name: "li_at",
      value: "private-session",
      domain: ".linkedin.com",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: "Lax" as const,
    }];

    await withDrivablePage({
      cdpUrl: "http://127.0.0.1:9222",
      browserFactory: async () => browser,
      storageState: { cookies, origins: [] },
    } as never);

    expect(defaultContext.addCookies).not.toHaveBeenCalled();
    expect(defaultContext.newPage).toHaveBeenCalledOnce();
  });

  it("says what to do when the attached browser has no open context", async () => {
    const { browser } = fakeAttached();
    browser.contexts = vi.fn(() => []);
    await expect(
      withDrivablePage({ cdpUrl: "http://127.0.0.1:9222", browserFactory: async () => browser } as never),
    ).rejects.toThrow(/no open context.*Open a tab/s);
  });
});
