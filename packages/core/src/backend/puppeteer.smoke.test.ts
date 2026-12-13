import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "puppeteer";
// Import from ../browser.js FIRST: it anchors the module graph (browser -> registry ->
// puppeteer -> browser is a cycle; loading browser.js first lets puppeteer.ts finish its class
// declaration before registry.ts instantiates the singletons, the same order index.ts and every
// other test use). Importing ./puppeteer.js before ../browser.js trips the cycle's TDZ.
import { gotoWithFallback, runActions, waitForChallengeResolved } from "../browser.js";
import { newPuppeteerTab, PuppeteerBackend } from "./puppeteer.js";

/**
 * GATED integration smoke — launches a REAL Puppeteer Chromium (headless AND headful) against
 * a local HTML fixture and asserts the Batch-1 parity guarantees end-to-end through the real
 * BrowserBackend seam (no mocks here — this file deliberately does NOT vi.mock puppeteer, so it
 * sees the real modules). Skipped automatically when Puppeteer's Chromium isn't installed, so CI
 * without the browser binary stays green; on a dev box with `puppeteer browsers install chrome`
 * done, it actually drives a window.
 *
 * The fixture is served over a real loopback HTTP server (127.0.0.1) rather than file:// so a
 * domain-scoped cookie (the exact shape a Playwright storageState carries — name/value/domain/
 * path) actually attaches and is readable via document.cookie. file:// pages reject host cookies,
 * and the backend's StorageState->setCookie normalizer maps `domain` (not a `url` field), so a
 * real http origin is what exercises the seeding path faithfully.
 *
 * Asserted (per the design's "Integration smoke (gated)"):
 *   - stealth is active: the headless `navigator.webdriver` tell is neutralized.
 *     (puppeteer-extra-plugin-stealth masks it: bare Puppeteer reports `true`; the plugin
 *     reports `false`/`undefined`. We assert it's NOT the `true` headless tell.)
 *   - the realistic desktop-Chrome UA is presented (not HeadlessChrome).
 *   - cookie seeding lands (a seeded domain cookie is readable as document.cookie).
 *   - page.content() returns the fixture HTML.
 */

// Detect a real, installed Puppeteer Chromium without launching: resolve the executable path and
// confirm the binary file exists. Wrapped so a resolution throw counts as "not installed".
function puppeteerInstalled(): boolean {
  try {
    const p = new PuppeteerBackend().executablePath();
    return !!p && existsSync(p);
  } catch {
    return false;
  }
}

const INSTALLED = puppeteerInstalled();

// Headful Chromium needs a real display server. On Linux that means an X server (or xvfb) — i.e.
// DISPLAY must be set; without it Puppeteer throws "Missing X server to start the headful browser".
// macOS/Windows have native windowing and don't need DISPLAY. So the headful iteration is gated on
// display availability the same way the suite is gated on INSTALLED: a headless-CI box (no DISPLAY)
// skips it instead of failing on an environment it can't satisfy. The headless case always runs.
const HEADFUL_OK = process.platform !== "linux" || !!process.env.DISPLAY;

// A self-describing fixture that prints navigator.webdriver, the UA, and document.cookie into the
// DOM so a single page.content() read after load lets us assert all four guarantees at once.
const FIXTURE_HTML = `<!doctype html><html><body>
  <h1>Browser capture fixture</h1>
  <div id="marker">FIXTURE_OK</div>
  <div id="wd"></div>
  <div id="ua"></div>
  <div id="cookie"></div>
  <input id="query" value="old value"><button id="apply" onclick="document.getElementById('result').textContent=document.getElementById('query').value">Apply</button>
  <div id="result"></div>
  <div id="editor" contenteditable="true">draft</div>
  <script>
    document.getElementById('wd').textContent = 'wd=' + String(navigator.webdriver);
    document.getElementById('ua').textContent = 'ua=' + navigator.userAgent;
    document.getElementById('cookie').textContent = 'cookie=' + document.cookie;
  </script>
</body></html>`;

let server: Server;
let origin = "";

beforeAll(async () => {
  if (!INSTALLED) return;
  server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(FIXTURE_HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe.skipIf(!INSTALLED)("PuppeteerBackend real smoke (headless + headful)", () => {
  it("runs the shared navigation, action, and challenge pipeline on modern Puppeteer", async () => {
    const { page, close } = await new PuppeteerBackend().open({ headless: true });
    try {
      await gotoWithFallback(page, origin, { waitUntil: "networkidle", timeout: 10000 });
      await runActions(page, [
        { type: "fill", selector: "#query", value: "new value" },
        { type: "waitForTimeout", ms: 1 },
        { type: "click", selector: "#apply" },
      ]);
      const result = await waitForChallengeResolved(page);
      expect(result.solved).toBe(true);
      expect(result.html).toContain('<div id="result">new value</div>');
      await runActions(page, [
        { type: "fill", selector: "#query", value: "" },
        { type: "click", selector: "#apply" },
      ]);
      expect(await page.content()).toContain('<div id="result"></div>');
    } finally { await close(); }
  }, 30000);

  it("fills a contenteditable element the way Playwright does", async () => {
    const { page, close } = await new PuppeteerBackend().open({ headless: true });
    try {
      await gotoWithFallback(page, origin, { waitUntil: "networkidle", timeout: 10000 });
      await runActions(page, [{ type: "fill", selector: "#editor", value: "replaced text" }]);
      expect(await page.content()).toContain('<div id="editor" contenteditable="true">replaced text</div>');
    } finally { await close(); }
  }, 30000);

  it("preserves refreshed shared localStorage when opening a child tab", async () => {
    const { rawPage, close } = await new PuppeteerBackend().openDrivable({
      headless: true,
      storageState: {
        cookies: [],
        origins: [{ origin, localStorage: [{ name: "token", value: "old" }] }],
      },
    });
    const page = rawPage as Page;
    try {
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      expect(await page.evaluate("localStorage.getItem('token')")).toBe("old");
      await page.evaluate("localStorage.setItem('token', 'new')");

      const child = await newPuppeteerTab(page);
      await child.goto(origin, { waitUntil: "domcontentloaded" });
      expect(await child.evaluate("localStorage.getItem('token')")).toBe("new");
      expect(await page.evaluate("localStorage.getItem('token')")).toBe("new");
    } finally {
      await close();
    }
  }, 60000);

  for (const headless of [true, false] as const) {
    // Headful needs a display server; skip that single case (not the whole suite) when none exists.
    const runner = headless ? it : it.skipIf(!HEADFUL_OK);
    runner(
      `launches ${headless ? "headless" : "headful"}, stealth active, realistic UA, cookie seeded, content captured`,
      async () => {
        const url = `${origin}/`;
        const backend = new PuppeteerBackend();
        const { page, close } = await backend.open({
          headless,
          // Seed via the Playwright-storageState cookie shape (name/value/domain/path) so the
          // backend's toCookieParam normalizer maps it onto page.setCookie and it attaches to the
          // 127.0.0.1 origin — readable back as document.cookie on the fixture.
          storageState: {
            cookies: [
              { name: "smoke_sid", value: "seeded123", domain: "127.0.0.1", path: "/" },
            ],
            origins: [],
          },
        });
        try {
          await gotoWithFallback(page, url, { waitUntil: "domcontentloaded", timeout: 30000 });
          const html = await page.content();

          // (4) page.content() returns the fixture HTML.
          expect(html).toContain("FIXTURE_OK");

          // (1) Stealth active: the headless webdriver tell is neutralized. Bare Puppeteer would
          // render "wd=true"; the stealth plugin masks it to false/undefined. Assert NOT the tell.
          expect(html).toContain("wd=");
          expect(html).not.toContain("wd=true");

          // (2) Realistic desktop-Chrome UA, not HeadlessChrome.
          // Derived from the running browser: a reduced desktop-Chrome UA with its real major.
          expect(html).toMatch(/ua=Mozilla\/5\.0 \([^)]+\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.0\.0\.0 Safari\/537\.36/);
          expect(html).not.toMatch(/ua=[^<]*Headless/i);

          // (3) Cookie seeding landed (readable from document.cookie on the fixture).
          expect(html).toContain("smoke_sid=seeded123");
        } finally {
          await close();
        }
      },
      60000,
    );
  }
});
