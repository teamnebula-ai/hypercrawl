/**
 * The Collector's push path: read the signed-in site's cookies from Chrome and
 * send them to a HyperCrawl server. chrome.* is faked; fetch is faked.
 */

import { describe, it, expect, vi } from "vitest";
import { collectSiteCookies, pushSession, sessionDomainForUrl, checkServerUrl } from "./capture.js";

const chromeCookie = (over: Record<string, unknown> = {}) => ({
  name: "session",
  value: "tok",
  domain: ".example.com",
  path: "/",
  expirationDate: 1_900_000_000,
  httpOnly: true,
  secure: true,
  sameSite: "no_restriction",
  ...over,
});

describe("sessionDomainForUrl", () => {
  it("drops www and keeps other subdomains", () => {
    expect(sessionDomainForUrl("https://www.linkedin.com/in/someone/")).toBe("linkedin.com");
    expect(sessionDomainForUrl("https://app.example.co.uk/x")).toBe("app.example.co.uk");
  });

  it("refuses pages that are not websites", () => {
    expect(sessionDomainForUrl("chrome://extensions")).toBeNull();
    expect(sessionDomainForUrl("not a url")).toBeNull();
  });
});

describe("checkServerUrl", () => {
  it("requires https except on this machine", () => {
    expect(checkServerUrl("https://crawl.example.com/")).toBe("https://crawl.example.com");
    expect(checkServerUrl("http://localhost:9967")).toBe("http://localhost:9967");
    expect(() => checkServerUrl("http://crawl.example.com")).toThrow(/https/);
    expect(() => checkServerUrl("")).toThrow(/server URL/);
  });
});

describe("collectSiteCookies", () => {
  it("merges the domain's cookies with the ones Chrome would send to the page, once each", async () => {
    const getAll = vi.fn(async (q: { domain?: string; url?: string }) =>
      q.domain
        ? [chromeCookie(), chromeCookie({ name: "lang", domain: "www.example.com", sameSite: "lax" })]
        : [chromeCookie()],
    );
    const cookies = await collectSiteCookies({ getAll }, "https://www.example.com/feed/", "example.com");
    expect(getAll).toHaveBeenCalledWith({ domain: "example.com" });
    expect(getAll).toHaveBeenCalledWith({ url: "https://www.example.com/feed/" });
    expect(cookies).toEqual([
      {
        name: "session",
        value: "tok",
        domain: ".example.com",
        path: "/",
        expires: 1_900_000_000,
        httpOnly: true,
        secure: true,
        sameSite: "None",
      },
      expect.objectContaining({ name: "lang", sameSite: "Lax" }),
    ]);
  });
  it("never reads LinkedIn cookies through either capture argument", async () => {
    const getAll = vi.fn();
    await expect(collectSiteCookies({ getAll }, "https://www.linkedin.com/feed/", "example.com")).rejects.toThrow(/stay|stays/);
    await expect(collectSiteCookies({ getAll }, "https://example.com/", "linkedin.com")).rejects.toThrow(/stay|stays/);
    expect(getAll).not.toHaveBeenCalled();
  });
});

describe("pushSession", () => {
  it("posts the cookies with the API key and returns the server's counts", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify({ saved: { domain: "example.com", cookieCount: 1, droppedOversized: [] } }), {
        status: 200,
      }),
    );
    const saved = await pushSession({
      serverUrl: "https://crawl.example.com",
      apiKey: "hc_key",
      domain: "example.com",
      cookies: [{ name: "session", value: "tok", domain: ".example.com", path: "/" }],
      fetchFn,
    });
    expect(saved).toEqual({ domain: "example.com", cookieCount: 1, droppedOversized: [] });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://crawl.example.com/v1/sessions");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer hc_key");
  });

  it("surfaces the server's reason when it refuses", async () => {
    const fetchFn = async () => new Response(JSON.stringify({ error: "invalid API key" }), { status: 401 });
    await expect(
      pushSession({ serverUrl: "https://crawl.example.com", apiKey: "bad", domain: "x.com", cookies: [], fetchFn }),
    ).rejects.toThrow("Wrong account or API key: invalid API key");
  });

  it("refuses to send without an API key", async () => {
    const fetchFn = vi.fn();
    await expect(
      pushSession({ serverUrl: "https://crawl.example.com", apiKey: "", domain: "x.com", cookies: [], fetchFn }),
    ).rejects.toThrow(/API key/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it("refuses LinkedIn cookies hidden under another domain before any request", async () => {
    const fetchFn = vi.fn();
    await expect(pushSession({ serverUrl: "https://crawl.example.com", apiKey: "hc_key", domain: "example.com",
      cookies: [{ name: "li_at", value: "tok", domain: ".linkedin.com", path: "/" }], fetchFn })).rejects.toThrow(/stays in Chrome/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
