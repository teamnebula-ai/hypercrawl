import { describe, it, expect, vi } from "vitest";
import { resolveProxyUrl, parseProxyUrl } from "@hypercrawl/core";
import { withSession, buildBrowserCapture, buildBrowserCaptureAll, buildDirectRenderHtml, meterPage, siteNativeProxy } from "./browser-capture.js";

describe("withSession", () => {
  it("substitutes a fresh session id into a {session} template", () => {
    const out = withSession("http://u:p_country-us_session-{session}_lifetime-30m@h:1", () => 0.123456789);
    expect(out).not.toContain("{session}");
    expect(out).toMatch(/_session-[a-z0-9]+_lifetime-30m@/);
  });
  it("leaves a proxy without the placeholder unchanged", () => {
    expect(withSession("http://u:p@h:1")).toBe("http://u:p@h:1");
  });
  it("replaces every occurrence", () => {
    expect(withSession("{session}/{session}", () => 0.5)).not.toContain("{session}");
  });
});

describe("buildBrowserCapture", () => {
  it("is undefined when no native/HYPERCRAWL proxy is configured (inert)", () => {
    expect(buildBrowserCapture({})).toBeUndefined();
  });
  it("is a function when a proxy is configured", () => {
    expect(typeof buildBrowserCapture({ HYPERCRAWL_NATIVE_PROXY: "http://u:p@h:1" })).toBe("function");
    expect(typeof buildBrowserCapture({ HYPERCRAWL_PROXY: "http://u:p@h:1" })).toBe("function");
  });
});

describe("logged-out captures on a proxy", () => {
  const env = { HYPERCRAWL_NATIVE_PROXY_X_COM: "http://u:p@metered.example:1" };

  it("refuse X, because the free direct route already shows everything logged out", async () => {
    expect(await buildBrowserCapture(env)!("https://x.com/ada", "UserTweets")).toBeNull();
    expect(await buildBrowserCaptureAll(env)!("https://x.com/ada", "UserTweets")).toEqual([]);
  });
});

describe("siteNativeProxy (per-site override)", () => {
  const X_PROXY = "http://u:p@residential.example:12321";

  it("uses HYPERCRAWL_NATIVE_PROXY_X_COM for x.com URLs", () => {
    expect(siteNativeProxy({ HYPERCRAWL_NATIVE_PROXY_X_COM: X_PROXY }, "https://x.com/nasa")).toBe(X_PROXY);
  });
  it("strips www. so www.x.com uses the same override", () => {
    expect(siteNativeProxy({ HYPERCRAWL_NATIVE_PROXY_X_COM: X_PROXY }, "https://www.x.com/nasa")).toBe(X_PROXY);
  });
  it("returns undefined for other hosts so they keep the shared native proxy", () => {
    expect(siteNativeProxy({ HYPERCRAWL_NATIVE_PROXY_X_COM: X_PROXY }, "https://www.linkedin.com/company/nasa/")).toBeUndefined();
  });
  it("returns undefined when no override is set", () => {
    expect(siteNativeProxy({ HYPERCRAWL_NATIVE_PROXY: "http://u:p@isp:1" }, "https://x.com/nasa")).toBeUndefined();
  });
  it("throws loudly on a malformed override value", () => {
    expect(() => siteNativeProxy({ HYPERCRAWL_NATIVE_PROXY_X_COM: "not a url" }, "https://x.com/nasa")).toThrow(
      /HYPERCRAWL_NATIVE_PROXY_X_COM must be an http\(s\) proxy URL/,
    );
  });
  it("counts an X-only override as a configured native proxy", () => {
    expect(typeof buildBrowserCapture({ HYPERCRAWL_NATIVE_PROXY_X_COM: X_PROXY })).toBe("function");
  });
});

describe("buildDirectRenderHtml", () => {
  /** The browser is the outside world; everything past opening it is real. */
  function fakeBrowser(html = "<html></html>") {
    const closed = vi.fn(async () => {});
    const open = vi.fn(async (_opts: { proxy?: string }) => ({
      page: {
        goto: vi.fn(async () => null),
        content: vi.fn(async () => html),
        waitForSelector: vi.fn(async () => null),
      },
      close: closed,
    }));
    return { open, closed };
  }

  it("turns the proxy off explicitly, because no value at all means the shared pool", async () => {
    const { open } = fakeBrowser();
    await buildDirectRenderHtml({ open: open as never })("https://x.com/ada");
    const proxy = open.mock.calls[0]![0].proxy;
    expect(proxy).toBe("");
    // Why "" and not undefined: the browser layer falls back to the pool on undefined.
    const env = { HYPERCRAWL_PROXIES: "http://u:p@pool.example:1" };
    expect(resolveProxyUrl(undefined, env)).toBe("http://u:p@pool.example:1");
    expect(parseProxyUrl(resolveProxyUrl(proxy, env))).toBeUndefined();
  });

  it("returns the rendered page", async () => {
    const { open } = fakeBrowser("<html><article>hi</article></html>");
    expect(await buildDirectRenderHtml({ open: open as never })("https://x.com/ada")).toContain("<article>");
  });

  it("closes the browser when the read fails", async () => {
    const { open, closed } = fakeBrowser();
    open.mockImplementationOnce(async () => ({
      page: {
        goto: vi.fn(async () => { throw new Error("nav failed"); }),
        content: vi.fn(async () => { throw new Error("page gone"); }),
        waitForSelector: vi.fn(async () => null),
      },
      close: closed,
    }));
    await expect(buildDirectRenderHtml({ open: open as never })("https://x.com/ada")).rejects.toThrow("page gone");
    expect(closed).toHaveBeenCalledOnce();
  });

  it("refuses to read LinkedIn logged out", async () => {
    const { open } = fakeBrowser();
    await expect(buildDirectRenderHtml({ open: open as never })("https://www.linkedin.com/in/ada")).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
  });
});

describe("meterPage", () => {
  it("logs the route and the bytes a page downloaded", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const listeners: Array<(e: { encodedDataLength: number }) => void> = [];
    const sends: Array<[string, unknown?]> = [];
    const page = {
      createCDPSession: async () => ({
        send: async (method: string, params?: unknown) => { sends.push([method, params]); return null; },
        on: (_e: string, l: (typeof listeners)[number]) => void listeners.push(l),
      }),
    };
    const report = await meterPage(page, "protected", "https://x.com/ada");
    expect(sends).toContainEqual(["Network.enable", undefined]);
    expect(sends.some(([m, p]) => m === "Network.setBlockedURLs" && Array.isArray((p as { urls: string[] }).urls))).toBe(true);
    listeners[0]!({ encodedDataLength: 1200 });
    listeners[0]!({ encodedDataLength: 300 });
    report();
    const line = JSON.parse(String(log.mock.calls[0]![0]).replace("[hypercrawl:read] ", ""));
    expect(line).toMatchObject({ event: "page", route: "protected", url: "https://x.com/ada", bytes: 1500 });
    log.mockRestore();
  });

  it("can meter without blocking when asked", async () => {
    const sends: string[] = [];
    const page = {
      createCDPSession: async () => ({
        send: async (method: string) => { sends.push(method); return null; },
        on: () => {},
      }),
    };
    await meterPage(page, "direct", "https://x.com/ada", false);
    expect(sends).toEqual(["Network.enable"]);
  });

  it("does nothing on a page it cannot measure", async () => {
    const report = await meterPage({}, "direct", "https://x.com/ada");
    expect(() => report()).not.toThrow();
  });

  it("never fails a read when measuring fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const page = { createCDPSession: async () => { throw new Error("no cdp"); } };
    const report = await meterPage(page, "direct", "https://x.com/ada");
    expect(() => report()).not.toThrow();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
