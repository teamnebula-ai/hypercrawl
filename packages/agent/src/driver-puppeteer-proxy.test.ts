import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "puppeteer";

const h = vi.hoisted(() => {
  function makePage(context: { newPage: () => Promise<unknown> }) {
    return {
      browserContext: () => context,
      authenticate: vi.fn(async (_credentials: { username: string; password: string }) => {}),
      setUserAgent: vi.fn(async () => {}),
      setViewport: vi.fn(async () => {}),
      setExtraHTTPHeaders: vi.fn(async () => {}),
      evaluateOnNewDocument: vi.fn(async () => {}),
      setCookie: vi.fn(async () => {}),
      goto: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
  }
  const pages: ReturnType<typeof makePage>[] = [];
  const context = {
    newPage: vi.fn<() => Promise<ReturnType<typeof makePage>>>(),
  };
  context.newPage.mockImplementation(async () => {
    const page = makePage(context);
    pages.push(page);
    return page;
  });
  const browser = { newPage: context.newPage, close: vi.fn(async () => {}) };
  const launcher = {
    use: vi.fn(() => launcher),
    launch: vi.fn(async () => browser),
  };
  return { pages, context, launcher };
});

vi.mock("puppeteer-extra", () => ({ default: h.launcher }));
vi.mock("puppeteer-extra-plugin-stealth", () => ({ default: () => ({ name: "stealth" }) }));

import { PuppeteerBackend } from "@hypercrawl/core";
import { createPuppeteerDriverPage } from "./driver-puppeteer.js";

beforeEach(() => {
  h.pages.length = 0;
  vi.clearAllMocks();
});

describe("Puppeteer driver proxy authentication", () => {
  it("authenticates each new tab, including tabs opened from a child, before navigation", async () => {
    const opened = await new PuppeteerBackend().openDrivable({
      proxyUrl: "http://proxy-user:p%40ss@proxy.example.test:8080",
      userAgent: "Agent/1",
      viewport: { width: 900, height: 700 },
      locale: "fr-FR",
      extraHTTPHeaders: { "X-Test": "fixture" },
      storageState: {
        cookies: [{ name: "sid", value: "fixture", domain: "example.test" }],
        origins: [{ origin: "https://example.test", localStorage: [{ name: "theme", value: "dark" }] }],
      },
    });
    const driver = createPuppeteerDriverPage(opened.rawPage as Page);
    const child = await driver.newTab();
    await child.goto("https://example.test", { waitUntil: "domcontentloaded" });
    const grandchild = await child.newTab();
    await grandchild.goto("https://example.test/next", { waitUntil: "domcontentloaded" });

    expect(h.pages).toHaveLength(3);
    for (const page of h.pages) {
      expect(page.authenticate).toHaveBeenCalledExactlyOnceWith({ username: "proxy-user", password: "p@ss" });
      expect(page.setUserAgent).toHaveBeenCalledWith(expect.objectContaining({ userAgent: "Agent/1" }));
      expect(page.setViewport).toHaveBeenCalledWith({ width: 900, height: 700 });
      expect(page.setExtraHTTPHeaders).toHaveBeenCalledWith({ "X-Test": "fixture", "Accept-Language": "fr-FR,en;q=0.9" });
      expect(page.evaluateOnNewDocument).toHaveBeenCalledWith(expect.stringContaining("__name"));
    }
    for (const page of h.pages.slice(1)) {
      expect(page.authenticate.mock.invocationCallOrder[0]).toBeLessThan(page.goto.mock.invocationCallOrder[0]!);
      expect(page.evaluateOnNewDocument.mock.invocationCallOrder.at(-1)).toBeLessThan(page.goto.mock.invocationCallOrder[0]!);
      expect(page.setCookie).not.toHaveBeenCalled();
      expect(page.evaluateOnNewDocument).not.toHaveBeenCalledWith(expect.stringContaining("localStorage.setItem"));
    }
    expect(h.pages[0]!.setCookie).toHaveBeenCalledOnce();
    expect(h.pages[0]!.evaluateOnNewDocument).toHaveBeenCalledWith(expect.stringContaining("localStorage.setItem"));
    await opened.close();
  });

  it("closes a new tab and rejects when its proxy authentication cannot be configured", async () => {
    const opened = await new PuppeteerBackend().openDrivable({
      proxyUrl: "http://proxy-user:pass@proxy.example.test:8080",
    });
    const child = await h.context.newPage();
    child.authenticate.mockRejectedValueOnce(new Error("proxy auth setup failed"));
    h.context.newPage.mockResolvedValueOnce(child);

    const driver = createPuppeteerDriverPage(opened.rawPage as Page);
    await expect(driver.newTab()).rejects.toThrow("proxy auth setup failed");
    expect(child.close).toHaveBeenCalledOnce();
    expect(child.goto).not.toHaveBeenCalled();
    await opened.close();
  });

  it("leaves credential-less proxy tabs unauthenticated", async () => {
    const opened = await new PuppeteerBackend().openDrivable({ proxyUrl: "http://proxy.example.test:8080" });
    await createPuppeteerDriverPage(opened.rawPage as Page).newTab();
    expect(h.pages[1]!.authenticate).not.toHaveBeenCalled();
    await opened.close();
  });
});
