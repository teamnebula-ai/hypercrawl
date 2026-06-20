/**
 * @hypercrawl/agent — GATED real Computer-Use dispatcher smoke (NO model).
 *
 * Exercises the PURE vision dispatcher (`createVisionDriver`) against a REAL headful
 * Puppeteer fixture page, end-to-end through the same seam production uses:
 * `withDrivablePage({ backend: "puppeteer" })` opens a stealth Puppeteer page,
 * `createPuppeteerDriverPage` adapts it to `DriverPage`, and `createVisionDriver` wraps
 * that. We then dispatch SYNTHETIC computer actions (a `left_click [x,y]` and a `type`,
 * the exact pair the spec's gated smoke names) and assert the page state changed — with
 * NO real model in the loop (the dispatcher is the thing under test).
 *
 * This is the dispatcher analog of `driver-puppeteer.smoke.test.ts`: no mocks, real
 * Puppeteer modules, SKIPPED automatically when Puppeteer's Chromium isn't installed so
 * CI without the browser binary stays green. The fixture is loaded via setContent (no
 * HTTP server). A button at known viewport coordinates flips a marker when clicked, and a
 * focused input records what `type` produced — both observable via page.evaluate.
 *
 * Coordinate fidelity: the page viewport is pinned to a known display size, so the
 * synthetic `[x, y]` we dispatch lands exactly on the fixture button (the production loop
 * pins the viewport to the tool's display size for the same reason).
 *
 * A MODEL-IN-THE-LOOP smoke (runVisionLoop with a real Anthropic call) is intentionally
 * NOT here — that is gated separately on ANTHROPIC_API_KEY and skipped by default; this
 * file needs no API key because it drives the dispatcher directly.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync } from "node:fs";
import type { Page as PuppeteerPage } from "puppeteer";
import { withDrivablePage, getBackend, type DrivablePage } from "@hypercrawl/core";
import { createPuppeteerDriverPage } from "./driver-puppeteer.js";
import { createVisionDriver, type VisionDriver } from "./vision-driver.js";

/** Detect a real, installed Puppeteer Chromium without launching it. */
function puppeteerInstalled(): boolean {
  try {
    const p = getBackend("puppeteer").executablePath();
    return !!p && existsSync(p);
  } catch {
    return false;
  }
}

const INSTALLED = puppeteerInstalled();

// Pin the viewport so the synthetic click coordinate lands deterministically on the
// button. The button is absolutely positioned at a known top-left so [x,y] inside it
// hits it regardless of layout.
const DISPLAY_W = 1024;
const DISPLAY_H = 768;

// A button absolutely positioned at (40,40) sized 200x60 -> its center is ~(140,70).
// Its click handler flips window.__clicked. A text input with a known id records typed
// text (we focus it by clicking it, then dispatch a `type`).
const FIXTURE_HTML = `<!doctype html><html><head><title>Vision Fixture</title>
  <style> body { margin: 0; } #btn { position: absolute; left: 40px; top: 40px; width: 200px; height: 60px; }
  #q { position: absolute; left: 40px; top: 140px; width: 300px; height: 40px; } </style></head><body>
  <button id="btn" type="button">Click Target</button>
  <input id="q" type="text" aria-label="Query" />
  <script>
    window.__clicked = false;
    window.__lastKey = '';
    document.getElementById('btn').addEventListener('click', function () { window.__clicked = true; });
    // Record the last key the document saw, so a dispatched \`key\` action is observable
    // independent of OS keymap (Ctrl+A vs Cmd+A select-all differs across platforms).
    document.addEventListener('keydown', function (ev) { window.__lastKey = ev.key; });
  </script>
</body></html>`;

let drivable: DrivablePage;
let rawPage: PuppeteerPage;
let driver: VisionDriver;

beforeAll(async () => {
  if (!INSTALLED) return;
  // Open a REAL Puppeteer drivable page with the viewport pinned to the display size,
  // then load the fixture in-page (setContent — no HTTP server).
  drivable = await withDrivablePage({
    backend: "puppeteer",
    headless: true,
    viewport: { width: DISPLAY_W, height: DISPLAY_H },
  });
  rawPage = drivable.page as unknown as PuppeteerPage;
  await rawPage.setContent(FIXTURE_HTML, { waitUntil: "domcontentloaded" });
  const driverPage = createPuppeteerDriverPage(rawPage);
  driver = createVisionDriver(driverPage);
}, 60000);

afterAll(async () => {
  if (drivable) await drivable.close();
});

describe.skipIf(!INSTALLED)("vision dispatcher real Puppeteer smoke (no model)", () => {
  it(
    "screenshot returns real PNG bytes; left_click flips the marker; type fills the focused input",
    async () => {
      // screenshot: the dispatcher screenshots the real page and base64-encodes it.
      const shot = await driver.dispatch({ action: "screenshot" });
      expect(typeof shot.screenshot).toBe("string");
      // PNG magic header base64 prefix; no data: prefix (the loop wraps it as an image block).
      expect(shot.screenshot!.startsWith("iVBORw0KGgo")).toBe(true);

      // left_click at the button's center (140,70). The real mouse click fires the
      // button's handler, flipping window.__clicked.
      await driver.dispatch({ action: "left_click", coordinate: [140, 70] });
      await rawPage.waitForFunction("window.__clicked === true", { timeout: 5000 });
      expect(await rawPage.evaluate("window.__clicked === true")).toBe(true);
      // The dispatcher tracked the cursor at the click point.
      expect(driver.cursor()).toEqual([140, 70]);

      // Focus the input by clicking it (its center ~ (190,160)), then dispatch a `type`.
      // The real keyboard types into the focused element, changing its value.
      await driver.dispatch({ action: "left_click", coordinate: [190, 160] });
      await driver.dispatch({ action: "type", text: "hello vision" });
      const fieldValue = await rawPage.evaluate("document.getElementById('q').value");
      expect(fieldValue).toBe("hello vision");
    },
    60000,
  );

  it(
    "key dispatch presses a normalized chord that reaches the real keyboard",
    async () => {
      // Dispatch a `key` action and prove the keystroke actually reached the real page's
      // keyboard. We assert on the OS-INDEPENDENT signal — the document's last-seen key —
      // rather than OS-specific select-all/delete editing semantics (Ctrl+A vs Cmd+A
      // differ across platforms). normalizeKeyChord("ctrl+a") -> "Control+a"; the chord's
      // terminal key is "a", so the document sees an "a" keydown.
      await rawPage.setContent(FIXTURE_HTML, { waitUntil: "domcontentloaded" });
      const driverPage = createPuppeteerDriverPage(rawPage);
      const d = createVisionDriver(driverPage);

      await d.dispatch({ action: "left_click", coordinate: [190, 160] }); // focus input
      await d.dispatch({ action: "key", text: "Escape" });
      await rawPage.waitForFunction("window.__lastKey === 'Escape'", { timeout: 5000 });
      expect(await rawPage.evaluate("window.__lastKey")).toBe("Escape");

      // A chord ("ctrl+a") also reaches the keyboard — its terminal key is "a".
      await d.dispatch({ action: "key", text: "ctrl+a" });
      await rawPage.waitForFunction("window.__lastKey === 'a'", { timeout: 5000 });
      expect(await rawPage.evaluate("window.__lastKey")).toBe("a");
    },
    60000,
  );
});
