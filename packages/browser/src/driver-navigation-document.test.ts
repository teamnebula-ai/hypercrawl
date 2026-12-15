import { afterEach, describe, expect, it, vi } from "vitest";
import type { DriverPage } from "@hypercrawl/core";
import type { Page as PlaywrightPage } from "playwright";
import type { Page as PuppeteerPage } from "puppeteer";
import { createDriver } from "./driver.js";
import { createPlaywrightDriverPage } from "./driver-playwright.js";
import { createPuppeteerDriverPage } from "./driver-puppeteer.js";

function documentPage(response?: { status: number; contentType?: string }) {
  return {
    url: () => "https://fixture.test/document",
    goto: vi.fn(async () => {}),
    content: vi.fn(async () => '<html><body><pre>{"ip":"fixture"}</pre></body></html>'),
    navigationResponse: () => response,
    newTab: vi.fn(),
  };
}

afterEach(() => vi.useRealTimers());

describe("driver document challenge settling", () => {
  it.each(["text/plain", "application/json; charset=utf-8", "application/problem+json"])(
    "does not poll a successful %s document", async (contentType) => {
      vi.useFakeTimers();
      const page = documentPage({ status: 200, contentType });
      const started = Date.now();
      const navigating = createDriver(page as unknown as DriverPage).navigate({ url: page.url() });
      await vi.runAllTimersAsync();
      await navigating;
      expect(Date.now() - started).toBe(0);
      expect(page.content).not.toHaveBeenCalled();
    },
  );

  it.each([
    { status: 200, contentType: "text/html" },
    { status: 200, contentType: "application/xhtml+xml" },
    { status: 403, contentType: "application/json" },
    { status: 429, contentType: "text/plain" },
    { status: 503, contentType: "application/json" },
    { status: 200 },
    undefined,
  ])("retains challenge checks for HTML, blocks, and missing metadata: %j", async (response) => {
    vi.useFakeTimers();
    const page = documentPage(response);
    page.content.mockResolvedValueOnce('<html><body>Checking your browser</body></html>')
      .mockResolvedValue('<html><body><h1>Ready</h1></body></html>');
    const navigating = createDriver(page as unknown as DriverPage).navigate({ url: page.url() });
    await vi.runAllTimersAsync();
    await navigating;
    expect(page.content).toHaveBeenCalledTimes(2);
  });

  it("uses the new tab's response metadata", async () => {
    vi.useFakeTimers();
    const initial = documentPage({ status: 200, contentType: "text/html" });
    const child = documentPage({ status: 200, contentType: "application/json" });
    initial.newTab.mockResolvedValue(child);
    const opening = createDriver(initial as unknown as DriverPage).openTab({ url: child.url() });
    await vi.runAllTimersAsync();
    await opening;
    expect(child.goto).toHaveBeenCalledOnce();
    expect(child.content).not.toHaveBeenCalled();
  });
});

describe.each([
  ["playwright", (page: unknown) => createPlaywrightDriverPage(page as PlaywrightPage)],
  ["puppeteer", (page: unknown) => createPuppeteerDriverPage(page as PuppeteerPage)],
] as const)("%s navigation response metadata", (_backend, adapt) => {
  it("exposes the final status and content type and clears them for response-less navigation", async () => {
    const raw = {
      goto: vi.fn().mockResolvedValueOnce({
        status: () => 403,
        headers: () => ({ "content-type": "application/json; charset=utf-8" }),
      }).mockResolvedValueOnce(null),
    };
    const page = adapt(raw);
    await page.goto("https://fixture.test/blocked", { waitUntil: "domcontentloaded" });
    expect(page.navigationResponse?.()).toEqual({ status: 403, contentType: "application/json; charset=utf-8" });
    await page.goto("https://fixture.test/blocked#section", { waitUntil: "domcontentloaded" });
    expect(page.navigationResponse?.()).toBeUndefined();
  });

  it("clears stale metadata before a failed navigation", async () => {
    const raw = {
      goto: vi.fn().mockResolvedValueOnce({
        status: () => 200,
        headers: () => ({ "content-type": "application/json" }),
      }).mockRejectedValueOnce(new Error("navigation failed")),
    };
    const page = adapt(raw);
    await page.goto("https://fixture.test/ready", { waitUntil: "domcontentloaded" });
    expect(page.navigationResponse?.()?.status).toBe(200);
    await expect(page.goto("https://fixture.test/failure", { waitUntil: "domcontentloaded" }))
      .rejects.toThrow("navigation failed");
    expect(page.navigationResponse?.()).toBeUndefined();
  });
});
