/**
 * GATED real-browser checks for the paced driver's safety on hand-written local pages
 * (loaded with setContent; no network):
 *  - a newline in paced text does not submit a form or an Enter-to-send composer;
 *  - a paced click on a covered or disabled element fails loudly and clicks nothing;
 *  - a paced append (clear:false) lands at the end of the existing value;
 *  - Puppeteer's fill really replaces a prefilled value and never presses Enter.
 * Skipped when the backend's Chromium is not installed.
 */

import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import { chromium, type Page } from "playwright";
import type { Page as PuppeteerPage } from "puppeteer";
import { withDrivablePage, getBackend } from "@hypercrawl/core";
import { createDriver } from "./driver.js";
import { createPlaywrightDriverPage } from "./driver-playwright.js";
import { createPuppeteerDriverPage } from "./driver-puppeteer.js";
import { createPacer } from "./pacing.js";
import type { AriaCapablePage } from "./driver.js";
import type { PageDriver } from "./types.js";

function playwrightInstalled(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}
function puppeteerInstalled(): boolean {
  try {
    const p = getBackend("puppeteer").executablePath();
    return !!p && existsSync(p);
  } catch {
    return false;
  }
}

const HTML = `<!doctype html><html><body style="margin:0">
<form id="f"><input id="i" style="width:300px" /></form>
<textarea id="chat" style="width:300px;height:60px"></textarea>
<input id="long" style="width:300px" value="${"a".repeat(55)}" />
<textarea id="longta" style="width:300px;height:60px">${"b".repeat(40)}</textarea>
<input id="pre" value="old value" />
<button id="covered" style="position:absolute;top:400px;left:20px;width:120px;height:40px">Go</button>
<button id="off" disabled style="position:absolute;top:460px;left:20px;width:120px;height:40px">Off</button>
<div id="overlay" style="position:fixed;inset:0;background:rgba(0,0,0,.2);display:none"></div>
<script>
  window.__s = { sub: 0, sent: 0, btn: 0, overlay: 0, off: 0 };
  document.getElementById('f').addEventListener('submit', function (e) { e.preventDefault(); __s.sub++; });
  document.getElementById('chat').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); __s.sent++; }
  });
  document.getElementById('covered').addEventListener('click', function () { __s.btn++; });
  document.getElementById('off').addEventListener('click', function () { __s.off++; });
  document.getElementById('overlay').addEventListener('click', function () { __s.overlay++; });
</script></body></html>`;

const pacer = () => createPacer({ seed: "real-smoke", sleep: async () => {}, typoRate: 0 });

type Ev = <T>(expr: string) => Promise<T>;

async function checks(driver: PageDriver, ev: Ev): Promise<void> {
  // Newline into a single-line input inside a form: no submit.
  await driver.type({ selector: "#i", text: "line one\nline two" });
  expect(await ev<number>("__s.sub")).toBe(0);
  // Newline into an Enter-to-send composer: no send, and the newline is kept.
  await driver.type({ selector: "#chat", text: "hello\nworld" });
  expect(await ev<number>("__s.sent")).toBe(0);
  expect(await ev<string>("document.getElementById('chat').value")).toBe("hello\nworld");

  // Append lands at the end.
  await driver.type({ selector: "#long", text: "ZZ", clear: false });
  expect(await ev<string>("document.getElementById('long').value")).toBe("a".repeat(55) + "ZZ");
  await driver.type({ selector: "#longta", text: "YY", clear: false });
  expect(await ev<string>("document.getElementById('longta').value")).toBe("b".repeat(40) + "YY");

  // Disabled button: loud failure, nothing clicked.
  await expect(driver.click({ selector: "#off" })).rejects.toThrow(/disabled/);
  // Covered button: loud failure, neither the button nor the overlay is clicked.
  await ev("document.getElementById('overlay').style.display = 'block'");
  await expect(driver.click({ selector: "#covered" })).rejects.toThrow(/covered/);
  expect(await ev<Record<string, number>>("__s")).toMatchObject({ btn: 0, overlay: 0, off: 0 });
  // Uncovered again: the same click works.
  await ev("document.getElementById('overlay').style.display = 'none'");
  await driver.click({ selector: "#covered" });
  expect(await ev<number>("__s.btn")).toBe(1);
}

describe.skipIf(!playwrightInstalled())("paced driver safety (Playwright)", () => {
  it("newline, covered/disabled click and append behave safely", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page: Page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
      await page.setContent(HTML);
      const dp = createPlaywrightDriverPage(page);
      await checks(createDriver(dp, { pacer: pacer() }), (e) => page.evaluate(e));
    } finally {
      await browser.close();
    }
  }, 60_000);
});

describe.skipIf(!puppeteerInstalled())("paced driver safety (Puppeteer)", () => {
  it("newline, covered/disabled click and append behave safely; fill replaces and never presses Enter", async () => {
    const drivable = await withDrivablePage({ backend: "puppeteer", headless: true });
    try {
      const raw = drivable.page as unknown as PuppeteerPage;
      await raw.setViewport({ width: 1000, height: 700 });
      await raw.setContent(HTML);
      const dp: AriaCapablePage = createPuppeteerDriverPage(raw);
      const ev: Ev = (e) => dp.evaluate(e);
      await checks(createDriver(dp, { pacer: pacer() }), ev);
      // Unpaced Puppeteer fill: replaces the prefilled value, and a newline is not Enter.
      const plain = createDriver(dp);
      await plain.type({ selector: "#pre", text: "new value" });
      expect(await ev<string>("document.getElementById('pre').value")).toBe("new value");
      await plain.type({ selector: "#i", text: "x\ny" });
      expect(await ev<number>("__s.sub")).toBe(0);
      // Paced clear also replaces the prefilled value.
      await createDriver(dp, { pacer: pacer() }).type({ selector: "#pre", text: "paced" });
      expect(await ev<string>("document.getElementById('pre').value")).toBe("paced");
    } finally {
      await drivable.close();
    }
  }, 90_000);
});
