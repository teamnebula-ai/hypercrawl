/**
 * S3: after a navigation the act driver waits out a self-solving challenge. A page that
 * merely looks blocked and is static (a thin stub, a denial or captcha gate) used to cost
 * the whole 3 s static window even when nothing more was coming. With a network-idle signal
 * from the backend the wait ends once the network is idle and the page stopped changing.
 * Friction detection still reads the first document, unchanged.
 *
 * The Playwright signal is a live probe (Phase 8 W3 review fix): Playwright's "networkidle"
 * load state fires once per document, so a page that starts polling after it fired still
 * read as idle. The adapter counts in-flight requests instead; idle is none in flight for
 * 500 ms. Checked in real Chromium against loopback pages.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "playwright";
import type { DriverPage } from "@hypercrawl/core";
import type { Page as PlaywrightPage } from "playwright";
import type { Page as PuppeteerPage } from "puppeteer";
import { createDriver } from "./driver.js";
import { createPlaywrightDriverPage } from "./driver-playwright.js";
import { createPuppeteerDriverPage } from "./driver-puppeteer.js";

const THIN = "<html><head><title>Fixture</title></head><body><a href='/compose'>Compose</a></body></html>";

function thinPage(idle?: (ms: number) => Promise<boolean>) {
  return {
    url: () => "http://fixture.test/",
    goto: vi.fn(async () => {}),
    content: vi.fn(async () => THIN),
    navigationResponse: () => ({ status: 200, contentType: "text/html" }),
    newTab: vi.fn(),
    ...(idle ? { waitForNetworkIdle: vi.fn(idle) } : {}),
  };
}

afterEach(() => vi.useRealTimers());

async function timedNavigate(page: ReturnType<typeof thinPage>): Promise<number> {
  vi.useFakeTimers();
  const started = Date.now();
  const navigating = createDriver(page as unknown as DriverPage).navigate({ url: page.url() });
  await vi.runAllTimersAsync();
  await navigating;
  return Date.now() - started;
}

describe("navigate settles a static thin page on network idle", () => {
  it("ends the wait once the network is idle and the page stopped changing", async () => {
    const page = thinPage(async () => true);
    const ms = await timedNavigate(page);
    expect(ms).toBeLessThan(1000);
    expect(page.waitForNetworkIdle).toHaveBeenCalledTimes(1);
  });

  it("keeps the 3 s static window for a backend without the signal", async () => {
    const ms = await timedNavigate(thinPage());
    expect(ms).toBeGreaterThanOrEqual(3000);
  });

  it("keeps the static window while the network stays busy", async () => {
    const page = thinPage((ms) => new Promise((r) => setTimeout(() => r(false), ms)));
    expect(await timedNavigate(page)).toBeGreaterThanOrEqual(3000);
  });
});

describe("backend network-idle signals", () => {
  it("puppeteer: waits for 500 ms without requests within the timeout; a timeout is false", async () => {
    const raw = { waitForNetworkIdle: vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Timeout")) };
    const page = createPuppeteerDriverPage(raw as unknown as PuppeteerPage);
    expect(await page.waitForNetworkIdle!(1500)).toBe(true);
    expect(await page.waitForNetworkIdle!(1500)).toBe(false);
    expect(raw.waitForNetworkIdle).toHaveBeenCalledWith({ idleTime: 500, timeout: 1500 });
  });
});

const QUIET = "<html><head><title>Quiet</title></head><body><h1>Access Denied</h1></body></html>";
// Polls only after Playwright's one-shot "networkidle" (500 ms after load) has fired.
const POLLING = `<html><head><title>Polling</title></head><body><h1>Access Denied</h1><script>
addEventListener("load", () => setTimeout(() => setInterval(() => fetch("/poll?" + Math.random()), 150), 700));
</script></body></html>`;
const HANGING = `<html><head><title>Hanging</title></head><body><h1>Access Denied</h1><script>fetch("/hang")</script></body></html>`;

describe("playwright network-idle signal is a live probe", () => {
  let server: Server;
  let base = "";
  let browser: Browser | null = null;
  let polls = 0;
  const hung: import("node:http").ServerResponse[] = [];

  beforeAll(async () => {
    try {
      browser = await chromium.launch({ headless: true });
    } catch {
      browser = null;
    }
    server = createServer((req, res) => {
      if (req.url?.startsWith("/poll?")) {
        polls++;
        res.end("ok");
        return;
      }
      if (req.url === "/hang") {
        hung.push(res);
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(req.url === "/page/polling" ? POLLING : req.url === "/hanging" ? HANGING : QUIET);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    for (const r of hung) r.end("late");
    await browser?.close();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const real = (name: string, fn: () => Promise<void>) => it(name, async (ctx) => {
    if (!browser) ctx.skip();
    await fn();
  }, 30_000);

  real("a quiet page is idle", async () => {
    const ctx = await browser!.newContext();
    try {
      const raw = await ctx.newPage();
      const page = createPlaywrightDriverPage(raw);
      await raw.goto(`${base}/quiet`);
      expect(await page.waitForNetworkIdle!(1500)).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  real("a page that keeps polling after its networkidle load state is not idle", async () => {
    const ctx = await browser!.newContext();
    try {
      const raw = await ctx.newPage();
      const page = createPlaywrightDriverPage(raw);
      await raw.goto(`${base}/page/polling`);
      await raw.waitForLoadState("networkidle");
      const before = polls;
      await raw.waitForTimeout(700);
      expect(polls).toBeGreaterThan(before);
      expect(await page.waitForNetworkIdle!(1000)).toBe(false);
    } finally {
      await ctx.close();
    }
  });

  real("a request still in flight is not idle", async () => {
    const ctx = await browser!.newContext();
    try {
      const raw = await ctx.newPage();
      const page = createPlaywrightDriverPage(raw);
      await raw.goto(`${base}/hanging`);
      expect(await page.waitForNetworkIdle!(1000)).toBe(false);
    } finally {
      await ctx.close();
    }
  });

  real("the request listeners are shared per page and removed when it closes", async () => {
    const ctx = await browser!.newContext();
    try {
      const raw = await ctx.newPage();
      const count = () => (["request", "requestfinished", "requestfailed"] as const)
        .map((e) => (raw as unknown as { listenerCount(e: string): number }).listenerCount(e));
      const baseline = count();
      createPlaywrightDriverPage(raw);
      createPlaywrightDriverPage(raw);
      expect(count()).toEqual(baseline.map((n) => n + 1));
      await raw.close();
      expect(count()).toEqual(baseline);
    } finally {
      await ctx.close();
    }
  });
});
