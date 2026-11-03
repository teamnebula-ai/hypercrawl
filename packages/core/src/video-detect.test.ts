import { describe, it, expect } from "vitest";
import { detectVideos, youtubeIdFromUrl, hasVideoPlayer } from "./video-detect.js";

describe("youtubeIdFromUrl", () => {
  it("parses watch, embed, shorts, and youtu.be", () => {
    expect(youtubeIdFromUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    expect(youtubeIdFromUrl("https://youtu.be/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    expect(youtubeIdFromUrl("https://www.youtube.com/embed/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    expect(youtubeIdFromUrl("https://www.youtube.com/shorts/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
  });

  it("rejects non-YouTube URLs", () => {
    expect(youtubeIdFromUrl("https://example.com/watch?v=dQw4w9WgXcQ")).toBeNull();
  });
});

describe("detectVideos", () => {
  it("detects a YouTube watch page URL even without embeds", () => {
    const found = detectVideos("<html><body><p>hi</p></body></html>", "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(found).toEqual([
      { kind: "youtube", youtubeId: "dQw4w9WgXcQ", videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
    ]);
  });

  it("detects YouTube iframe embeds on article pages", () => {
    const html = `<html><body>
      <h1>Talk</h1>
      <iframe src="https://www.youtube.com/embed/abcDEF12345"></iframe>
      <p>notes</p>
    </body></html>`;
    const found = detectVideos(html, "https://news.example.com/post");
    expect(found.some((v) => v.kind === "youtube" && v.youtubeId === "abcDEF12345")).toBe(true);
    expect(hasVideoPlayer(html, "https://news.example.com/post")).toBe(true);
  });

  it("detects HTML5 video with source", () => {
    const html = `<html><body>
      <video controls>
        <source src="/media/talk.mp4" type="video/mp4" />
      </video>
    </body></html>`;
    const found = detectVideos(html, "https://kernel.example.com/talk");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      kind: "html5",
      videoUrl: "https://kernel.example.com/media/talk.mp4",
    });
  });

  it("returns empty for article-only pages", () => {
    const html = "<html><body><article><p>No player here</p></article></body></html>";
    expect(detectVideos(html, "https://example.com/a")).toEqual([]);
    expect(hasVideoPlayer(html, "https://example.com/a")).toBe(false);
  });
});
