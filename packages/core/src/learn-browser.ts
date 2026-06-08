/**
 * Live network-learning glue — the seam that lets the acquisition waterfall
 * populate its own API-replay fast path.
 *
 * `makeLearnApi` is pure orchestration over an injected session opener (open ->
 * navigate -> settle -> stop -> distill), so it is fully unit-testable with a
 * fake handle and never touches a real browser. `openBrowserRecordingSession` is
 * the thin Playwright wiring (withDrivablePage + recordApiTraffic) that mirrors
 * the agent's defaultRunAgent: browser-touching glue, exercised end-to-end rather
 * than in unit tests.
 *
 * Wire `makeLearnApi(openBrowserRecordingSession)` into acquireData's `learnApi`
 * dep: on the first (browser) acquisition of a URL the data API is recorded and
 * stored, so every subsequent acquisition short-circuits to browserless replay.
 */

import { withDrivablePage, type DrivablePageOptions } from "./browser.js";
import { recordApiTraffic, type NetworkRecorder, type ResponseEmitter } from "./network.js";
import { learnApiFromCaptured } from "./waterfall.js";
import type { CapturedRequest } from "./api-replay.js";

/** A live recording session: the response recorder plus drive/teardown handles. */
export interface RecordingHandle {
  recorder: NetworkRecorder;
  /** Navigate the recording page to a URL (and wait for it to load). */
  navigate: (url: string) => Promise<void>;
  /** Pause to let late XHR/fetch traffic settle into the recorder. */
  settle: (ms: number) => Promise<void>;
  /** Tear down the page/context (and browser when this call launched it). */
  close: () => Promise<void>;
}

export type OpenRecordingSession = () => Promise<RecordingHandle>;

export interface LearnApiOptions {
  /** How long to let network traffic settle after navigation (ms, default 2500). */
  settleMs?: number;
}

/**
 * Build a learnApi(url, needle) function from a session opener. Opens the session,
 * navigates, lets traffic settle, stops the recorder, then distills the captured
 * responses into a replayable CapturedRequest. The session is always closed, even
 * if navigation throws.
 */
export function makeLearnApi(
  open: OpenRecordingSession,
  opts: LearnApiOptions = {},
): (url: string, needle: string) => Promise<CapturedRequest | null> {
  const settleMs = opts.settleMs ?? 2500;
  return async (url, needle) => {
    const handle = await open();
    try {
      await handle.navigate(url);
      await handle.settle(settleMs);
      await handle.recorder.stop();
      return await learnApiFromCaptured(handle.recorder.captured, needle);
    } finally {
      await handle.close();
    }
  };
}

/**
 * Open a real recording session: a drivable Playwright page with a network
 * recorder attached. Navigation waits for "networkidle" so XHR/fetch APIs have
 * fired by the time the recorder is stopped.
 */
export async function openBrowserRecordingSession(opts: DrivablePageOptions = {}): Promise<RecordingHandle> {
  const drivable = await withDrivablePage(opts);
  const recorder: NetworkRecorder = recordApiTraffic(drivable.page as unknown as ResponseEmitter);
  return {
    recorder,
    navigate: async (url) => {
      await drivable.page.goto(url, { waitUntil: "networkidle", timeout: 30_000 });
    },
    settle: async (ms) => {
      await drivable.page.waitForTimeout(ms);
    },
    close: drivable.close,
  };
}
