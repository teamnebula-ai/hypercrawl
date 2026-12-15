/**
 * @hypercrawl/agent — GATED real Puppeteer agent smoke.
 *
 * Drives a local fixture form on the REAL Puppeteer backend, end-to-end through the same
 * seam production uses: `withDrivablePage({ backend: "puppeteer" })` opens a stealth
 * Puppeteer page, `createPuppeteerDriver` wraps it into the shared `createDriver` loop, and
 * we exercise the four agent primitives the Batch 2 spec's gated smoke calls for:
 *   - `read_page` returns interactive refs (the in-page snapshot runs on Puppeteer),
 *   - `type` fills a field (Puppeteer fill = focus + select-all + type),
 *   - `click` submits the form (ref-resolved click on the submit button),
 *   - `screenshot` returns real PNG bytes.
 *
 * No mocks here — this file deliberately does NOT vi.mock puppeteer, so it sees the real
 * modules. It is SKIPPED automatically when Puppeteer's Chromium isn't installed, so CI
 * without the browser binary stays green; on a dev box with `puppeteer browsers install
 * chrome` done, it actually launches a window and drives it (headless).
 *
 * The fixture is loaded via `page.setContent` (no network/HTTP server needed — the spec
 * says "drive a LOCAL fixture form"); the form's submit handler flips a marker the test
 * reads back via page.evaluate, so the submit is observable without a navigation.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync } from "node:fs";
import type { Page as PuppeteerPage } from "puppeteer";
import { withDrivablePage, getBackend, type DrivablePage } from "@hypercrawl/core";
import { createPuppeteerDriver } from "./driver.js";
import type { PageDriver } from "./types.js";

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

// A self-contained fixture: a form whose submit handler sets a window marker (so a
// successful submit is observable), an input with an accessible label, and a button.
const FIXTURE_HTML = `<!doctype html><html><head><title>Form Zero</title></head><body>
  <h1>Smoke Fixture</h1>
  <p>Drive me with the real Puppeteer backend.</p>
  <form id="f">
    <input type="text" aria-label="Query" id="q" />
    <button type="submit">Search Now</button>
  </form>
  <!-- Two standalone buttons used by the role+text resolver regression: clicking each by
       its accessible name must hit the right one, even on a SECOND resolve (the in-page
       resolver must not let a stale data-hc-rt marker from the first resolve shadow it). -->
  <button type="button" id="alpha">Alpha Action</button>
  <button type="button" id="beta">Beta Action</button>
  <script>
    document.getElementById('f').addEventListener('submit', function (ev) {
      ev.preventDefault();
      window.__submitted = true;
    });
    document.getElementById('alpha').addEventListener('click', function () {
      window.__lastClicked = 'alpha';
    });
    document.getElementById('beta').addEventListener('click', function () {
      window.__lastClicked = 'beta';
    });
  </script>
</body></html>`;

let drivable: DrivablePage;
let rawPage: PuppeteerPage;
let driver: PageDriver;

beforeAll(async () => {
  if (!INSTALLED) return;
  // Open a REAL Puppeteer drivable page through the production seam, then load the fixture
  // in-page (setContent — no HTTP server). The page comes back through DrivablePage.page
  // typed as Playwright Page on this struct; on the puppeteer path it is a Puppeteer page,
  // so we cast it back to drive setContent and to feed createPuppeteerDriver.
  drivable = await withDrivablePage({ backend: "puppeteer", headless: true });
  rawPage = drivable.page as unknown as PuppeteerPage;
  await rawPage.setContent(FIXTURE_HTML, { waitUntil: "domcontentloaded" });
  driver = createPuppeteerDriver(rawPage);
}, 60000);

afterAll(async () => {
  if (drivable) await drivable.close();
});

describe.skipIf(!INSTALLED)("Puppeteer agent driver real smoke (local fixture form)", () => {
  it(
    "read_page returns refs; type fills the field; click submits; screenshot returns PNG bytes",
    async () => {
      // read_page: the in-page snapshot runs on the real Puppeteer page and returns refs.
      const snap = await driver.readPage();
      expect(snap.title).toBe("Form Zero");
      expect(snap.markdown).toContain("Drive me with the real Puppeteer backend");
      expect(snap.elements.length).toBeGreaterThanOrEqual(2);
      for (const el of snap.elements) {
        expect(el.ref).toMatch(/^e\d+$/);
      }

      const field = snap.elements.find((e) => e.name === "Query");
      expect(field).toBeTruthy();
      expect(field!.role).toBe("textbox");
      const submit = snap.elements.find((e) => e.name.includes("Search Now"));
      expect(submit).toBeTruthy();
      expect(submit!.role).toBe("button");

      // type: Puppeteer fill = focus + select-all + type. Read the field's value back via an
      // in-page evaluate (a getter expression — string-bodied, runtime-agnostic).
      await driver.type({ ref: field!.ref, text: "hello puppeteer" });
      const fieldValue = await rawPage.evaluate(
        "document.getElementById('q').value",
      );
      expect(fieldValue).toBe("hello puppeteer");

      // click: ref-resolved click on the submit button fires the form's submit handler,
      // which flips window.__submitted. Wait for the marker, then assert it.
      await driver.click({ ref: submit!.ref });
      await rawPage.waitForFunction("window.__submitted === true", { timeout: 5000 });
      const submitted = await rawPage.evaluate("window.__submitted === true");
      expect(submitted).toBe(true);

      // screenshot: real PNG bytes (base64, PNG magic header), the loop's image-block source.
      const b64 = await driver.screenshot();
      expect(typeof b64).toBe("string");
      expect(b64.startsWith("data:")).toBe(false);
      expect(b64.startsWith("iVBORw0KGgo")).toBe(true);
    },
    60000,
  );

  it(
    "role+text resolve targets the right element on a SECOND resolve (no stale data-hc-rt shadow)",
    async () => {
      // Regression for the in-page role+text resolver: it stamps ONE element with a
      // data-hc-rt marker and returns `[data-hc-rt="..."]`. Because the per-call marker
      // counter often restarts at the same value, a second resolve could stamp the SAME
      // marker on a different element while the first element still carried it — then
      // page.$ would pick the stale (DOM-first) element. We click two distinct buttons by
      // accessible name in sequence and assert EACH fires its own handler, proving the
      // resolver clears priors so the returned selector is single-occupant each time.
      await rawPage.setContent(FIXTURE_HTML, { waitUntil: "domcontentloaded" });

      await driver.click({ role: "button", text: "Alpha Action" });
      await rawPage.waitForFunction("window.__lastClicked === 'alpha'", { timeout: 5000 });
      expect(await rawPage.evaluate("window.__lastClicked")).toBe("alpha");

      // Second resolve: "Beta Action" must hit beta, not a stale-marked alpha.
      await driver.click({ role: "button", text: "Beta Action" });
      await rawPage.waitForFunction("window.__lastClicked === 'beta'", { timeout: 5000 });
      expect(await rawPage.evaluate("window.__lastClicked")).toBe("beta");

      // And exactly one element should carry the resolver's marker at any time.
      const markerCount = await rawPage.evaluate(
        "document.querySelectorAll('[data-hc-rt]').length",
      );
      expect(markerCount).toBeLessThanOrEqual(1);
    },
    60000,
  );
});
