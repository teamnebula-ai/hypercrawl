import { describe, it, expect } from "vitest";
import { enrichCrawlVideo, crawlHasUsableContent } from "./video-enrich.js";
import { playwrightVideoFramePage, type VideoFramePage } from "./video-frames.js";

describe("enrichCrawlVideo", () => {
  it("returns null when no player is present", async () => {
    const out = await enrichCrawlVideo("<p>hi</p>", "https://example.com/");
    expect(out).toBeNull();
  });

  it("prefers YouTube captions and skips frames", async () => {
    const player = {
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [{ baseUrl: "https://caption.test/en", languageCode: "en" }],
        },
      },
    };
    const watchHtml = `ytInitialPlayerResponse = ${JSON.stringify(player)};`;
    let opened = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("youtube.com/watch")) return new Response(watchHtml, { status: 200 });
      if (url.includes("caption.test")) {
        return new Response(
          `<transcript><text>This is a long enough YouTube caption transcript for the test.</text></transcript>`,
          { status: 200 },
        );
      }
      return new Response("no", { status: 404 });
    };
    const out = await enrichCrawlVideo(
      "<html><body>watch</body></html>",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      {
        fetch: fakeFetch,
        openFramePage: async () => {
          opened++;
          throw new Error("should not open frames when transcript exists");
        },
      },
    );
    expect(opened).toBe(0);
    expect(out?.enrichment.transcriptSource).toBe("youtube_captions");
    expect(out?.enrichment.frameCount).toBe(0);
    const md = out!.markdownSuffix("# Title\n\nBody");
    expect(md).toContain("## Video transcript");
    expect(md).toContain("long enough YouTube caption");
  });

  it("falls back to frames when captions are missing", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(`ytInitialPlayerResponse = ${JSON.stringify({ captions: {} })};`, { status: 200 });

    const page: VideoFramePage = {
      async getVideoDurationSec() {
        return 0;
      },
      async seekVideo() {},
      async screenshot() {
        return Buffer.from("fakepng");
      },
    };

    const out = await enrichCrawlVideo(
      `<html><body><video src="https://cdn.example.com/a.mp4"></video></body></html>`,
      "https://kernel.example.com/talk",
      {
        fetch: fakeFetch,
        openFramePage: async () => ({ page, close: async () => undefined }),
      },
    );
    expect(out?.enrichment.kind).toBe("html5");
    expect(out?.enrichment.transcriptSource).toBe("none");
    expect(out?.enrichment.frameCount).toBeGreaterThan(0);
    expect(out!.markdownSuffix("")).toContain("frame(s) attached");
  });
});

describe("crawlHasUsableContent", () => {
  it("accepts markdown or video transcript/frames", () => {
    expect(crawlHasUsableContent("hello", null)).toBe(true);
    expect(crawlHasUsableContent("", null)).toBe(false);
    expect(
      crawlHasUsableContent("", {
        kind: "youtube",
        transcript: "x".repeat(25),
        transcriptSource: "youtube_captions",
        frameCount: 0,
      }),
    ).toBe(true);
    expect(
      crawlHasUsableContent("", {
        kind: "html5",
        frameCount: 1,
        frames: [{ mime: "image/png", base64: "aa" }],
        transcriptSource: "none",
      }),
    ).toBe(true);
  });
});

/**
 * The Ugmonk hang: a product page with a hero <video> whose metadata had loaded, so each frame was
 * an element screenshot of a video Playwright never saw as visible. Every screenshot waited out
 * Playwright's own 30 s default, six times, long after the page budget. The enrichment's
 * `timeoutMs` is a wall clock for the whole step, frames included, whatever the page does.
 */
describe("enrichCrawlVideo keeps to its wall clock", () => {
  const VIDEO_PAGE = `<html><body><video src="https://cdn.example.com/a.mp4"></video><p>Product</p></body></html>`;
  const noCaptions: typeof fetch = async () => new Response("no", { status: 404 });
  const never = <T>() => new Promise<T>(() => {});

  it("returns by its deadline when a frame screenshot never resolves, and closes the page", async () => {
    let closed = 0;
    const page: VideoFramePage = {
      getVideoDurationSec: async () => 60,
      seekVideo: async () => {},
      screenshot: () => never<Buffer>(),
    };
    const started = Date.now();
    const out = await enrichCrawlVideo(VIDEO_PAGE, "https://shop.example.com/p", {
      fetch: noCaptions,
      timeoutMs: 1_500,
      openFramePage: async () => ({ page, close: async () => void closed++ }),
    });
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(out?.enrichment.frameCount).toBe(0);
    expect(out?.enrichment.reason).toMatch(/time/);
    expect(closed).toBeGreaterThanOrEqual(1);
  });

  it("returns by its deadline when opening the frame page never resolves", async () => {
    const started = Date.now();
    const out = await enrichCrawlVideo(VIDEO_PAGE, "https://shop.example.com/p", {
      fetch: noCaptions,
      timeoutMs: 1_500,
      openFramePage: () => never(),
    });
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(out?.enrichment.frameCount).toBe(0);
  });

  it("aborts the frame page's signal when time runs out, so a page still opening is released", async () => {
    let seen: { signal?: AbortSignal; timeoutMs?: number } | undefined;
    const out = await enrichCrawlVideo(VIDEO_PAGE, "https://shop.example.com/p", {
      fetch: noCaptions,
      timeoutMs: 1_200,
      openFramePage: (_url, o) => {
        seen = o;
        return never();
      },
    });
    expect(out?.enrichment.reason).toMatch(/time/);
    expect(seen?.signal).toBeDefined();
    expect(seen?.signal?.aborted).toBe(true);
    expect(seen?.timeoutMs).toBeGreaterThan(0);
    expect(seen?.timeoutMs).toBeLessThanOrEqual(1_200);
  });

  it("does not abort the frame page's signal when capture finishes in time", async () => {
    let signal: AbortSignal | undefined;
    const page: VideoFramePage = {
      getVideoDurationSec: async () => 0,
      seekVideo: async () => {},
      screenshot: async () => Buffer.from("png"),
    };
    await enrichCrawlVideo(VIDEO_PAGE, "https://shop.example.com/p", {
      fetch: noCaptions,
      timeoutMs: 1_500,
      openFramePage: async (_url, o) => {
        signal = o?.signal;
        return { page, close: async () => {} };
      },
    });
    expect(signal?.aborted).toBe(false);
  });

  it("keeps the frames taken before the deadline, and hands each screenshot only the time left", async () => {
    const timeouts: Array<number | undefined> = [];
    let shots = 0;
    const page: VideoFramePage = {
      getVideoDurationSec: async () => 60,
      seekVideo: async () => {},
      screenshot: (o) => {
        timeouts.push(o?.timeoutMs);
        shots++;
        return shots <= 2 ? Promise.resolve(Buffer.from("png")) : never<Buffer>();
      },
    };
    const out = await enrichCrawlVideo(VIDEO_PAGE, "https://shop.example.com/p", {
      fetch: noCaptions,
      timeoutMs: 1_500,
      openFramePage: async () => ({ page, close: async () => {} }),
    });
    expect(out?.enrichment.frameCount).toBe(2);
    expect(timeouts.length).toBeGreaterThanOrEqual(3);
    for (const t of timeouts) {
      expect(t).toBeGreaterThan(0);
      expect(t).toBeLessThanOrEqual(1_500);
    }
  });
});

describe("playwrightVideoFramePage", () => {
  it("caps an element screenshot, and its full-page fallback, at the time it is given", async () => {
    const seen: Array<{ where: string; timeout?: number }> = [];
    const pw = {
      evaluate: async () => 0,
      locator: () => ({
        first: () => ({
          screenshot: async (o: { type: "png"; timeout?: number }) => {
            seen.push({ where: "element", timeout: o.timeout });
            throw new Error("element not visible");
          },
        }),
      }),
      screenshot: async (o: { type: "png"; timeout?: number }) => {
        seen.push({ where: "page", timeout: o.timeout });
        return Buffer.from("png");
      },
    };
    await playwrightVideoFramePage(pw).screenshot({ selector: "video", timeoutMs: 1_234 });
    expect(seen).toEqual([
      { where: "element", timeout: 1_234 },
      { where: "page", timeout: 1_234 },
    ]);
  });
});
