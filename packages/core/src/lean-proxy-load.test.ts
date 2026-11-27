import { describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright";
import { fetchRenderedHtml, leanLoadBlocks } from "./browser.js";

describe("leanLoadBlocks", () => {
  it("blocks images, fonts and media", () => {
    expect(leanLoadBlocks("https://cdn.example.com/a.png", "image")).toBe(true);
    expect(leanLoadBlocks("https://example.com/f.woff2", "font")).toBe(true);
    expect(leanLoadBlocks("https://example.com/v.mp4", "media")).toBe(true);
  });

  it("keeps the document, the site's own scripts, styles and data calls", () => {
    expect(leanLoadBlocks("https://example.com/", "document")).toBe(false);
    expect(leanLoadBlocks("https://example.com/app.js", "script")).toBe(false);
    expect(leanLoadBlocks("https://example.com/app.css", "stylesheet")).toBe(false);
    expect(leanLoadBlocks("https://example.com/api/x", "xhr")).toBe(false);
  });

  it("blocks tracker, chat and consent hosts, including their subdomains", () => {
    expect(leanLoadBlocks("https://www.googletagmanager.com/gtm.js?id=1", "script")).toBe(true);
    expect(leanLoadBlocks("https://region1.google-analytics.com/g/collect", "fetch")).toBe(true);
    expect(leanLoadBlocks("https://connect.facebook.net/en_US/fbevents.js", "script")).toBe(true);
    expect(leanLoadBlocks("https://code.tidio.co/x.js", "script")).toBe(true);
    expect(leanLoadBlocks("https://cdn.useproof.com/proof.js", "script")).toBe(true);
    expect(leanLoadBlocks("https://static.axept.io/sdk.js", "script")).toBe(true);
  });

  it("keeps a tracker host's scripts when crawling that site itself", () => {
    expect(leanLoadBlocks("https://cdn.segment.com/a.js", "script", "https://segment.com/docs")).toBe(false);
    expect(leanLoadBlocks("https://cdn.segment.com/a.js", "script", "https://example.com/")).toBe(true);
    expect(leanLoadBlocks("https://www.facebook.com/tr?id=1", "script", "https://example.com/")).toBe(true);
    expect(leanLoadBlocks("https://www.facebook.com/somepage", "document", "https://example.com/")).toBe(false);
  });

  it("matches tracker hosts on a dot boundary only", () => {
    expect(leanLoadBlocks("https://notgoogletagmanager.com/x.js", "script")).toBe(false);
  });

  it("never blocks captcha or challenge hosts, whatever the resource type", () => {
    expect(leanLoadBlocks("https://www.gstatic.com/recaptcha/img.png", "image")).toBe(false);
    expect(leanLoadBlocks("https://www.google.com/recaptcha/api2/anchor", "document")).toBe(false);
    expect(leanLoadBlocks("https://newassets.hcaptcha.com/c/x.png", "image")).toBe(false);
    expect(leanLoadBlocks("https://challenges.cloudflare.com/turnstile/v0/api.js", "script")).toBe(false);
  });

  it("keeps a request it cannot parse", () => {
    expect(leanLoadBlocks("not a url", "script")).toBe(false);
  });
});

function fakeBrowser() {
  const route = vi.fn(async () => undefined);
  const page = {
    goto: vi.fn().mockResolvedValue(undefined),
    content: vi.fn().mockResolvedValue("<html>ok</html>"),
    route,
  };
  const context = { newPage: vi.fn().mockResolvedValue(page), close: vi.fn().mockResolvedValue(undefined) };
  const browser = {
    newContext: vi.fn().mockResolvedValue(context),
    newPage: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as Browser;
  return { browser, route, page };
}

describe("fetchRenderedHtml leanLoad", () => {
  it("installs the lean filter before navigation when asked", async () => {
    const { browser, route, page } = fakeBrowser();
    await fetchRenderedHtml("https://example.com", { browser, solveChallenge: false, leanLoad: true });
    expect(route).toHaveBeenCalledWith("**/*", expect.any(Function));
    expect(route.mock.invocationCallOrder[0]!).toBeLessThan(page.goto.mock.invocationCallOrder[0]!);
  });

  it("leaves ordinary loads unfiltered", async () => {
    const { browser, route } = fakeBrowser();
    await fetchRenderedHtml("https://example.com", { browser, solveChallenge: false });
    expect(route).not.toHaveBeenCalled();
  });
});
