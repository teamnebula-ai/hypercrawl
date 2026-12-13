import { describe, it, expect } from "vitest";
import { enrichCrawlVideo, crawlHasUsableContent } from "./video-enrich.js";
import type { VideoFramePage } from "./video-frames.js";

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
