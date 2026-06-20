/**
 * Puppeteer learn-mode parity — the Puppeteer twin of `openBrowserRecordingSession`.
 *
 * Learn mode is the live network-recording pass that feeds Layer 1 (API replay):
 * open a drivable page, attach `recordApiTraffic` to its "response" stream, navigate,
 * let traffic settle, stop the recorder, and distill. `learn-browser.ts` already does
 * this on Playwright; this file does the identical thing on the Puppeteer backend so a
 * job can ask for `backend: "puppeteer"` on learn/acquire, not just on capture.
 *
 * Nothing about the recording logic is re-implemented: `recordApiTraffic`/
 * `findDataResponse`/`makeLearnApi`/`makeSinglePassLearn` are reused unchanged. The
 * Puppeteer `HTTPResponse` already satisfies the structural `ResponseLike` surface the
 * recorder reads (`url/status/headers/json/request().method()/.resourceType()`), and
 * the Puppeteer `Page` already satisfies `ResponseEmitter` (`on("response", …)`), so the
 * recorder attaches with the same cast the Playwright path uses.
 *
 * The ONE Puppeteer-specific divergence from `openBrowserRecordingSession` is `settle`:
 * the Playwright path calls `page.waitForTimeout(ms)`, but Puppeteer ≥ 22 REMOVED
 * `page.waitForTimeout`. So `settle` here is a plain promise-timer (a pure delay, not a
 * page method) — semantically identical (let late XHR/fetch land into the recorder) but
 * runtime-agnostic. `navigate` uses `gotoWithFallback` over the same structural
 * `NavigablePage` surface, and `content`/`close` map straight onto the live page +
 * backend teardown handle.
 */

import { withDrivablePage, gotoWithFallback, type DrivablePageOptions, type NavigablePage } from "./browser.js";
import { recordApiTraffic, type NetworkRecorder, type ResponseEmitter } from "./network.js";
import type { RecordingHandle } from "./learn-browser.js";

/** A pure delay (ms) — used in place of the Playwright-only `page.waitForTimeout`. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Open a real Puppeteer recording session: a drivable Puppeteer page with a network
 * recorder attached, exposing the SAME `RecordingHandle` contract as
 * `openBrowserRecordingSession`. `withDrivablePage({ backend: "puppeteer", ... })` opens
 * the stealth Puppeteer page (Batch 1's UA/proxy/sessions/headless setup); the live page
 * is handed back through `DrivablePage.page` (a Puppeteer page on this path), and we cast
 * it to the minimal structural surfaces the recorder/navigator need — exactly as the
 * Playwright opener does. Navigation waits for "networkidle" so XHR/fetch APIs have fired
 * by the time the recorder is stopped; `content()` reads the rendered HTML of that same
 * navigation, so one pass yields both the HTML and the data API.
 *
 * Note: `opts.backend` is forced to "puppeteer" here regardless of what the caller passes,
 * since this opener IS the puppeteer path; the rest of `opts` (storageState/proxy/headless/
 * stealth/userAgent) is threaded straight through.
 */
export async function openPuppeteerRecordingSession(opts: DrivablePageOptions = {}): Promise<RecordingHandle> {
  const drivable = await withDrivablePage({ ...opts, backend: "puppeteer" });
  const recorder: NetworkRecorder = recordApiTraffic(drivable.page as unknown as ResponseEmitter);
  return {
    recorder,
    navigate: async (url) => {
      await gotoWithFallback(drivable.page as unknown as NavigablePage, url, {
        waitUntil: "networkidle",
        timeout: 30_000,
      });
    },
    // Puppeteer has no page.waitForTimeout — a plain timer settles late traffic identically.
    settle: async (ms) => {
      await delay(ms);
    },
    content: () => drivable.page.content(),
    close: drivable.close,
  };
}
