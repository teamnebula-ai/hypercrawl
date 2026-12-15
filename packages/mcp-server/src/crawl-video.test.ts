import { describe, it, expect } from "vitest";
import { crawlWithVideoEnrichment, videoCrawlContentBlocks } from "./crawl-video.js";

describe("crawlWithVideoEnrichment", () => {
  it("leaves ordinary pages unchanged", async () => {
    const html = "<html><body><h1>Hi</h1><p>Article text here.</p></body></html>";
    const out = await crawlWithVideoEnrichment(html, "https://example.com/a", { allowFrames: false });
    expect(out.video).toBeUndefined();
    expect(out.usable).toBe(true);
    expect(out.markdown).toContain("Article text");
  });

  it("appends YouTube transcript when captions resolve", async () => {
    const player = {
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [{ baseUrl: "https://caption.test/en", languageCode: "en" }],
        },
      },
    };
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("youtube.com/watch")) {
        return new Response(`ytInitialPlayerResponse = ${JSON.stringify(player)};`, { status: 200 });
      }
      return new Response(
        `<transcript><text>Kernel talk transcript line that is long enough.</text></transcript>`,
        { status: 200 },
      );
    };
    const out = await crawlWithVideoEnrichment(
      "<html><body><p>watch page</p></body></html>",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      { fetch: fakeFetch, allowFrames: false },
    );
    expect(out.video?.transcriptSource).toBe("youtube_captions");
    expect(out.markdown).toContain("## Video transcript");
    const blocks = videoCrawlContentBlocks(out);
    expect(blocks[0]).toMatchObject({ type: "text" });
    expect(blocks.some((b) => b.type === "image")).toBe(false);
  });

  it("emits image blocks when only frames are available", async () => {
    const out = await crawlWithVideoEnrichment(
      `<html><body><video src="https://cdn.example.com/a.mp4"></video></body></html>`,
      "https://kernel.example.com/talk",
      {
        allowFrames: true,
        openFramePage: async () => ({
          page: {
            async getVideoDurationSec() {
              return 0;
            },
            async seekVideo() {},
            async screenshot() {
              return Buffer.from("pngbytes");
            },
          },
          close: async () => undefined,
        }),
      },
    );
    expect(out.video?.frameCount).toBeGreaterThan(0);
    const blocks = videoCrawlContentBlocks(out);
    expect(blocks.filter((b) => b.type === "image").length).toBeGreaterThan(0);
  });
});

describe("crawlWithVideoEnrichment page deadline", () => {
  it("answers by the page deadline when frame capture hangs, with the page's own markdown", async () => {
    const html = `<html><body><video src="https://cdn.example.com/a.mp4"></video><h1>Calendar prints</h1><p>Twelve fine art prints.</p></body></html>`;
    const started = Date.now();
    const out = await crawlWithVideoEnrichment(html, "https://shop.example.com/p", {
      fetch: async () => new Response("no", { status: 404 }),
      deadlineAt: Date.now() + 1_500,
      openFramePage: () => new Promise(() => {}),
    });
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(out.usable).toBe(true);
    expect(out.markdown).toContain("Calendar prints");
  });

  it("does not start frame capture when the page deadline has already passed", async () => {
    let opened = 0;
    const html = `<html><body><video src="https://cdn.example.com/a.mp4"></video><h1>Calendar prints</h1><p>Twelve fine art prints.</p></body></html>`;
    const out = await crawlWithVideoEnrichment(html, "https://shop.example.com/p", {
      fetch: async () => new Response("no", { status: 404 }),
      deadlineAt: Date.now() - 1,
      openFramePage: async () => {
        opened++;
        throw new Error("should not open");
      },
    });
    expect(opened).toBe(0);
    expect(out.markdown).toContain("Calendar prints");
  });
});
