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

import { withDrivablePage, gotoWithFallback, type DrivablePageOptions, type NavigablePage } from "./browser.js";
import { recordApiTraffic, type CapturedResponse, type NetworkRecorder, type ResponseEmitter } from "./network.js";
import { learnApiFromCaptured } from "./waterfall.js";
import { resolveBackend } from "./backend/registry.js";
import { openPuppeteerRecordingSession } from "./learn-puppeteer.js";
import type { CapturedRequest } from "./api-replay.js";

/** A live recording session: the response recorder plus drive/teardown handles. */
export interface RecordingHandle {
  recorder: NetworkRecorder;
  /** Navigate the recording page to a URL (and wait for it to load). */
  navigate: (url: string) => Promise<void>;
  /** Pause to let late XHR/fetch traffic settle into the recorder. */
  settle: (ms: number) => Promise<void>;
  /** Capture the rendered HTML of the recording page (the same navigation). */
  content: () => Promise<string>;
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
 * fired by the time the recorder is stopped. `content()` reads the rendered HTML
 * of that same navigation, so one pass yields both the HTML and the data API.
 */
export async function openBrowserRecordingSession(opts: DrivablePageOptions = {}): Promise<RecordingHandle> {
  const drivable = await withDrivablePage(opts);
  const recorder: NetworkRecorder = recordApiTraffic(drivable.page as unknown as ResponseEmitter);
  return {
    recorder,
    navigate: async (url) => {
      await gotoWithFallback(drivable.page as unknown as NavigablePage, url, {
        waitUntil: "networkidle",
        timeout: 30_000,
      });
    },
    settle: async (ms) => {
      await drivable.page.waitForTimeout(ms);
    },
    content: () => drivable.page.content(),
    close: drivable.close,
  };
}

/**
 * Open a recording session on the backend the job asked for. Mirrors the backend
 * selection of `withDrivablePage`/`fetchRenderedHtml`: an explicit `opts.backend` wins,
 * else `HYPERCRAWL_BACKEND` env, else the default "playwright" — so an omitted backend
 * yields the unchanged Playwright recording path (`openBrowserRecordingSession`). The
 * "puppeteer" branch routes to `openPuppeteerRecordingSession`, which opens a stealth
 * Puppeteer recording page via the same backend seam.
 *
 * This is the seam the data tools' learn tier wires through (Batch 1 wired its capture
 * tier the same way): `makeLearnApi`/`makeSinglePassLearn` take an injected
 * `OpenRecordingSession`, so handing them `() => openRecordingSession(opts)` makes the
 * learn pass honor the requested backend without changing their orchestration.
 */
export function openRecordingSession(opts: DrivablePageOptions = {}): Promise<RecordingHandle> {
  return resolveBackend(opts.backend) === "puppeteer"
    ? openPuppeteerRecordingSession(opts)
    : openBrowserRecordingSession(opts);
}

/** A fetchHtml/learnApi pair that share ONE recording browser pass. */
export interface SinglePassLearn {
  /** Fetch rendered HTML via a recording session, caching the captured API traffic. */
  fetchHtml: (url: string) => Promise<string>;
  /** Distill the data API from the capture cached by a prior fetchHtml of that URL. */
  learnApi: (url: string, needle: string) => Promise<CapturedRequest | null>;
}

/**
 * Build a one-pass {fetchHtml, learnApi} pair from a session opener. `fetchHtml`
 * opens ONE recording session: navigate -> settle -> capture HTML -> stop -> cache
 * the recorded responses keyed by URL, then close. `learnApi` distills a replayable
 * request from that cached capture WITHOUT opening a second browser — so the
 * acquisition waterfall learns the data API during its single existing HTML pass
 * instead of double-launching. learnApi yields null when no fetchHtml ran for the
 * URL (nothing cached) or when the capture didn't carry the needle.
 */
export function makeSinglePassLearn(open: OpenRecordingSession, opts: LearnApiOptions = {}): SinglePassLearn {
  const settleMs = opts.settleMs ?? 2500;
  const cache = new Map<string, CapturedResponse[]>();
  return {
    fetchHtml: async (url) => {
      const handle = await open();
      try {
        await handle.navigate(url);
        await handle.settle(settleMs);
        const html = await handle.content();
        await handle.recorder.stop();
        cache.set(url, handle.recorder.captured);
        return html;
      } finally {
        await handle.close();
      }
    },
    learnApi: async (url, needle) => {
      const captured = cache.get(url);
      if (!captured) return null;
      return learnApiFromCaptured(captured, needle);
    },
  };
}
