/**
 * Minimal page surface for spaced HTML5 / player screenshots.
 * Playwright pages are adapted via `playwrightVideoFramePage`.
 */
export interface VideoFramePage {
  getVideoDurationSec(selector: string): Promise<number>;
  seekVideo(selector: string, tMs: number): Promise<void>;
  /**
   * Screenshot bytes (PNG). Prefer element when selector is provided. `timeoutMs` caps the wait for
   * the element: without it Playwright waits its own 30 s for a video it never sees as visible.
   */
  screenshot(opts?: { selector?: string; timeoutMs?: number }): Promise<Buffer>;
}

export interface VideoFrame {
  tMs?: number;
  mime: "image/png";
  base64: string;
}

export interface CaptureVideoFramesOpts {
  maxFrames?: number;
  /** Soft cap on decoded PNG bytes before base64 (~1.5MB raw). */
  maxFrameBytes?: number;
  selector?: string;
  /** Epoch ms to stop by: no frame is started after it, and each screenshot gets only the time left. */
  deadlineAt?: number;
  /** Called with each frame as it is taken, so a caller that stops waiting still has the frames so far. */
  onFrame?: (frame: VideoFrame) => void;
}

/** Structural Playwright page bits we need — avoids importing playwright types here for tests. */
export interface PlaywrightLikePage {
  // String form avoids DOM lib types in this Node package (see stealth.ts / puppeteer tests).
  evaluate(pageFunction: string): Promise<unknown>;
  locator(selector: string): { first(): { screenshot(opts: { type: "png"; timeout?: number }): Promise<Buffer> } };
  screenshot(opts: { type: "png"; timeout?: number }): Promise<Buffer>;
}

function jsonLit(value: unknown): string {
  return JSON.stringify(value);
}

/** Adapt a Playwright Page (or compatible) to VideoFramePage. */
export function playwrightVideoFramePage(page: PlaywrightLikePage): VideoFramePage {
  return {
    async getVideoDurationSec(selector) {
      const result = await page.evaluate(
        `(() => {
          const el = document.querySelector(${jsonLit(selector)});
          if (!el || el.tagName !== "VIDEO") return 0;
          const d = el.duration;
          return Number.isFinite(d) && d > 0 ? d : 0;
        })()`,
      );
      return typeof result === "number" ? result : 0;
    },
    async seekVideo(selector, tMs) {
      await page.evaluate(
        `(() => {
          const el = document.querySelector(${jsonLit(selector)});
          if (!el || el.tagName !== "VIDEO") return;
          el.pause();
          el.currentTime = ${jsonLit(tMs)} / 1000;
        })()`,
      );
    },
    async screenshot(opts) {
      const shot = { type: "png" as const, ...(opts?.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}) };
      if (opts?.selector) {
        try {
          return await page.locator(opts.selector).first().screenshot(shot);
        } catch {
          return page.screenshot(shot);
        }
      }
      return page.screenshot(shot);
    },
  };
}

const DEFAULT_MAX_FRAMES = 6;
/** Longest one frame's screenshot may wait for its element (Playwright's own default is 30 s). */
const FRAME_SHOT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_FRAME_BYTES = 1_500_000;

/**
 * Capture up to N spaced frames from an HTML5 video (or viewport fallback).
 * Seeks via HTMLMediaElement when a video element exists; otherwise screenshots the viewport.
 */
export async function captureVideoFrames(
  page: VideoFramePage,
  opts: CaptureVideoFramesOpts = {},
): Promise<VideoFrame[]> {
  const maxFrames = Math.min(Math.max(opts.maxFrames ?? DEFAULT_MAX_FRAMES, 1), 6);
  const maxBytes = opts.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const selector = opts.selector ?? "video";

  const durationSec = await page.getVideoDurationSec(selector).catch(() => 0);

  const timestamps: number[] = [];
  if (durationSec > 0) {
    for (let i = 0; i < maxFrames; i++) {
      const frac = maxFrames === 1 ? 0 : i / (maxFrames - 1);
      timestamps.push(Math.min(durationSec * 0.95, durationSec * frac) * 1000);
    }
  } else {
    for (let i = 0; i < Math.min(maxFrames, 3); i++) timestamps.push(i * 1000);
  }

  const frames: VideoFrame[] = [];
  const left = (): number => (opts.deadlineAt === undefined ? Infinity : opts.deadlineAt - Date.now());
  for (const tMs of timestamps) {
    if (left() <= 0) break;
    if (durationSec > 0) {
      await page.seekVideo(selector, tMs).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 120));
    } else if (tMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(tMs, 500)));
    }

    let buf: Buffer;
    try {
      buf = await page.screenshot({
        selector: durationSec > 0 ? selector : undefined,
        timeoutMs: Math.max(1, Math.floor(Math.min(left(), FRAME_SHOT_TIMEOUT_MS))),
      });
    } catch {
      continue;
    }
    if (!buf || buf.length === 0 || buf.length > maxBytes) continue;
    const frame: VideoFrame = {
      tMs: durationSec > 0 ? Math.round(tMs) : undefined,
      mime: "image/png",
      base64: buf.toString("base64"),
    };
    frames.push(frame);
    opts.onFrame?.(frame);
    if (frames.length >= maxFrames) break;
  }
  return frames;
}
