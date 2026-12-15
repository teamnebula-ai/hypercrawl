/**
 * navigator.webdriver on browsers core did NOT launch. Minimal stealth relies on the
 * `--disable-blink-features=AutomationControlled` launch switch, which only reaches the
 * browsers core launches itself. A browser launched elsewhere with Playwright's default
 * `--enable-automation` (the CLI persistent browser, attached over CDP) or injected by the
 * caller (`opts.browser`) reports navigator.webdriver === true unless the stealth layer
 * covers it. Real Chromium; skipped when none launches.
 */
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withDrivablePage } from "./browser.js";
import { buildStealthScripts } from "./stealth.js";
import { DEFAULT_FINGERPRINT } from "./fingerprint.js";
import { runInNewContext } from "node:vm";

const executablePath = process.env.EGRESS_TEST_CHROMIUM || undefined;
let server: Server;
let origin = "";

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<title>wd</title>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
afterEach(() => vi.unstubAllEnvs());

/** A Navigator-like global whose prototype getter reports `flag`, like Chrome's. */
function fakeWindow(flag: boolean): { navigator: { webdriver: boolean } } {
  class Navigator {}
  Object.defineProperty(Navigator.prototype, "webdriver", { get: () => flag, configurable: true, enumerable: true });
  const navigator = new Navigator() as { webdriver: boolean };
  return { navigator, Navigator } as unknown as { navigator: { webdriver: boolean } };
}

describe("minimal stealth scripts: webdriver guard", () => {
  it("turns an automation-flagged navigator.webdriver into false, on the prototype", () => {
    const win = fakeWindow(true) as unknown as Record<string, unknown> & { navigator: { webdriver: boolean } };
    for (const s of buildStealthScripts(DEFAULT_FINGERPRINT, undefined, "minimal")) {
      runInNewContext(s, { window: win, ...win });
    }
    expect(win.navigator.webdriver).toBe(false);
    // No own property on navigator (detectors list own props of navigator).
    expect(Object.getOwnPropertyNames(win.navigator)).toEqual([]);
  });

  it("leaves the native getter alone when the launch switch already made it false", () => {
    const win = fakeWindow(false) as unknown as Record<string, unknown> & { navigator: { webdriver: boolean } };
    const proto = Object.getPrototypeOf(win.navigator) as object;
    const before = Object.getOwnPropertyDescriptor(proto, "webdriver")!.get;
    for (const s of buildStealthScripts(DEFAULT_FINGERPRINT, undefined, "minimal")) {
      runInNewContext(s, { window: win, ...win });
    }
    expect(Object.getOwnPropertyDescriptor(proto, "webdriver")!.get).toBe(before);
    expect(win.navigator.webdriver).toBe(false);
  });
});

async function webdriverOn(page: Page): Promise<unknown> {
  await page.goto(`${origin}/x`);
  return page.evaluate(() => (navigator as unknown as { webdriver?: boolean }).webdriver);
}

describe("navigator.webdriver on browsers core did not launch (real Chromium)", () => {
  it("a browser launched elsewhere with --enable-automation and attached over CDP reports false", async (ctx) => {
    vi.stubEnv("HYPERCRAWL_ALLOW_PRIVATE_NETWORK", "1");
    vi.stubEnv("HYPERCRAWL_STEALTH_PATCHES", "");
    const dir = mkdtempSync(join(tmpdir(), "hc-wd-cdp-"));
    let ext: BrowserContext | null = null;
    try {
      // Exactly how the CLI persistent browser is launched (Playwright defaults).
      ext = await chromium.launchPersistentContext(dir, {
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args: ["--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1"],
      });
    } catch {
      rmSync(dir, { recursive: true, force: true });
      ctx.skip();
    }
    try {
      const portFile = join(dir, "DevToolsActivePort");
      for (let i = 0; i < 50 && !existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 100));
      const port = readFileSync(portFile, "utf8").split("\n")[0]!.trim();
      // Sanity: the external browser itself is automation-flagged.
      const raw = ext!.pages()[0] ?? (await ext!.newPage());
      expect(await webdriverOn(raw)).toBe(true);
      const { page, close } = await withDrivablePage({ cdpUrl: `http://127.0.0.1:${port}` });
      try {
        expect(await webdriverOn(page as Page)).toBe(false);
      } finally {
        await close();
      }
    } finally {
      await ext?.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("an injected browser launched with Playwright defaults reports false", async (ctx) => {
    vi.stubEnv("HYPERCRAWL_ALLOW_PRIVATE_NETWORK", "1");
    vi.stubEnv("HYPERCRAWL_STEALTH_PATCHES", "");
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
    try {
      browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    } catch {
      ctx.skip();
    }
    try {
      const { page, close } = await withDrivablePage({ browser: browser! });
      try {
        expect(await webdriverOn(page as Page)).toBe(false);
      } finally {
        await close();
      }
    } finally {
      await browser?.close();
    }
  }, 60_000);
});
