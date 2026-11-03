/**
 * Minimal page surface for spaced HTML5 / player screenshots.
 * Playwright pages are adapted via `playwrightVideoFramePage`.
 */
export interface VideoFramePage {
  getVideoDurationSec(selector: string): Promise<number>;
  seekVideo(selector: string, tMs: number): Promise<void>;
  /** Screenshot bytes (PNG). Prefer element when selector is provided. */
  screenshot(opts?: { selector?: string }): Promise<Buffer>;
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
}

/** Structural Playwright page bits we need — avoids importing playwright types here for tests. */
export interface PlaywrightLikePage {
  // String form avoids DOM lib types in this Node package (see stealth.ts / puppeteer tests).
  evaluate(pageFunction: string): Promise<unknown>;
  locator(selector: string): { first(): { screenshot(opts: { type: "png" }): Promise<Buffer> } };
  screenshot(opts: { type: "png" }): Promise<Buffer>;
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
      if (opts?.selector) {
        try {
          return await page.locator(opts.selector).first().screenshot({ type: "png" });
        } catch {
          return page.screenshot({ type: "png" });
        }
      }
      return page.screenshot({ type: "png" });
    },
  };
}

const DEFAULT_MAX_FRAMES = 6;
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
  for (const tMs of timestamps) {
    if (durationSec > 0) {
      await page.seekVideo(selector, tMs).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 120));
    } else if (tMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(tMs, 500)));
    }

    let buf: Buffer;
    try {
      buf = await page.screenshot({ selector: durationSec > 0 ? selector : undefined });
    } catch {
      continue;
    }
    if (!buf || buf.length === 0 || buf.length > maxBytes) continue;
    frames.push({
      tMs: durationSec > 0 ? Math.round(tMs) : undefined,
      mime: "image/png",
      base64: buf.toString("base64"),
    });
    if (frames.length >= maxFrames) break;
  }
  return frames;
}
