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
 * Both openers return the same handle (`recordingHandleFor`): navigation waits for "load"
 * (Puppeteer has no "networkidle" value at all, its names are networkidle0/2, so the earlier
 * `waitUntil: "networkidle"` made every live Puppeteer learn pass throw), and the settle is the
 * shared bounded SPA settle over Puppeteer's own request events and `evaluate`, with no
 * `page.waitForTimeout` (removed in Puppeteer 22).
 */

import { withDrivablePage, type DrivablePageOptions } from "./browser.js";
import { recordingHandleFor, type RecordingHandle } from "./learn-browser.js";

/**
 * Open a real Puppeteer recording session: a drivable Puppeteer page with a network
 * recorder attached, exposing the SAME `RecordingHandle` contract as
 * `openBrowserRecordingSession`. `withDrivablePage({ backend: "puppeteer", ... })` opens
 * the stealth Puppeteer page (Batch 1's UA/proxy/sessions/headless setup); the live page
 * is handed back through `DrivablePage.page` (a Puppeteer page on this path), and we cast
 * it to the minimal structural surfaces the recorder/navigator need — exactly as the
 * Playwright opener does. Navigation waits for "load", then the bounded SPA settle lets late
 * XHR/fetch APIs land before the recorder is stopped; `content()` reads the rendered HTML of that same
 * navigation, so one pass yields both the HTML and the data API.
 *
 * Note: `opts.backend` is forced to "puppeteer" here regardless of what the caller passes,
 * since this opener IS the puppeteer path; the rest of `opts` (storageState/proxy/headless/
 * stealth/userAgent) is threaded straight through.
 */
export async function openPuppeteerRecordingSession(opts: DrivablePageOptions = {}): Promise<RecordingHandle> {
  const drivable = await withDrivablePage({ ...opts, backend: "puppeteer" });
  return recordingHandleFor(drivable.page, drivable.close);
}
