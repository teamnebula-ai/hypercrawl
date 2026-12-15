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
import {
  SETTLE_DEFAULTS,
  settleRecordingPage,
  trackNetworkActivity,
  type EvaluatingPage,
  type RequestEmitter,
  type SettleResult,
} from "./spa-settle.js";

/** A live recording session: the response recorder plus drive/teardown handles. */
export interface RecordingHandle {
  recorder: NetworkRecorder;
  /** Navigate the recording page to a URL (and wait for it to load). */
  navigate: (url: string) => Promise<void>;
  /**
   * Let late XHR/fetch traffic land in the recorder: a bounded SPA settle (network-idle plus
   * a DOM-quiet window, only when the page looks like an SPA) capped at `maxMs`. Live sessions
   * report what they did; fakes may resolve to nothing.
   */
  settle: (maxMs: number) => Promise<SettleResult | void>;
  /** Capture the rendered HTML of the recording page (the same navigation). */
  content: () => Promise<string>;
  /** Tear down the page/context (and browser when this call launched it). */
  close: () => Promise<void>;
}

export type OpenRecordingSession = () => Promise<RecordingHandle>;

export interface LearnApiOptions {
  /**
   * Cap on the adaptive settle after navigation (ms). Default: HYPERCRAWL_LEARN_SETTLE_MAX_MS,
   * else 6000. Static pages return at once; only SPAs wait, and never past this.
   */
  settleMs?: number;
}

/** The settle cap from HYPERCRAWL_LEARN_SETTLE_MAX_MS (default 6000 ms). */
export function learnSettleCapMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.HYPERCRAWL_LEARN_SETTLE_MAX_MS ?? "").trim();
  const n = raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : SETTLE_DEFAULTS.maxMs;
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
  return async (url, needle) => {
    const handle = await open();
    try {
      await handle.navigate(url);
      await handle.settle(opts.settleMs ?? learnSettleCapMs());
      await handle.recorder.stop();
      return await learnApiFromCaptured(handle.recorder.captured, needle);
    } finally {
      await handle.close();
    }
  };
}

/**
 * Open a real recording session: a drivable Playwright page with a network recorder and a
 * request-activity tracker attached before navigation. Navigation waits for "load" (not
 * "networkidle", which a long poll or beacon never lets fire); the bounded SPA settle then
 * decides how long late XHR/fetch traffic needs. `content()` reads the rendered HTML of that
 * same navigation, so one pass yields both the HTML and the data API.
 */
export async function openBrowserRecordingSession(opts: DrivablePageOptions = {}): Promise<RecordingHandle> {
  const drivable = await withDrivablePage(opts);
  return recordingHandleFor(drivable.page, drivable.close);
}

/**
 * The backend-neutral recording handle over a live page: Playwright and Puppeteer pages both
 * satisfy the response/request event and `evaluate` surfaces used here.
 */
export function recordingHandleFor(page: unknown, close: () => Promise<void>): RecordingHandle {
  const recorder: NetworkRecorder = recordApiTraffic(page as ResponseEmitter);
  const tracked = trackNetworkActivity(page as RequestEmitter);
  const live = page as NavigablePage & EvaluatingPage & { content(): Promise<string> };
  return {
    recorder,
    navigate: async (url) => {
      await gotoWithFallback(live, url, { waitUntil: "load", timeout: 30_000 });
    },
    settle: (maxMs) => settleRecordingPage(live, tracked.activity, { maxMs }),
    content: () => live.content(),
    close: async () => {
      tracked.detach();
      await close();
    },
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
  const cache = new Map<string, CapturedResponse[]>();
  return {
    fetchHtml: async (url) => {
      const handle = await open();
      try {
        await handle.navigate(url);
        await handle.settle(opts.settleMs ?? learnSettleCapMs());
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
