import { describe, it, expect } from "vitest";
import { parseCaptionPayload, fetchYouTubeCaptions } from "./youtube-captions.js";

describe("parseCaptionPayload", () => {
  it("parses XML timedtext", () => {
    const xml = `<?xml version="1.0"?><transcript>
      <text start="0" dur="1">Hello</text>
      <text start="1" dur="1">world</text>
    </transcript>`;
    expect(parseCaptionPayload(xml)).toBe("Hello\nworld");
  });

  it("parses WEBVTT", () => {
    const vtt = `WEBVTT

00:00:00.000 --> 00:00:01.000
Hello

00:00:01.000 --> 00:00:02.000
world
`;
    expect(parseCaptionPayload(vtt)).toBe("Hello\nworld");
  });
});

describe("fetchYouTubeCaptions", () => {
  it("returns transcript from player response caption tracks", async () => {
    const player = {
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            { baseUrl: "https://caption.test/en", languageCode: "en", kind: "asr" },
          ],
        },
      },
    };
    const html = `var ytInitialPlayerResponse = ${JSON.stringify(player)};`;
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("youtube.com/watch")) {
        return new Response(html, { status: 200 });
      }
      if (url.includes("caption.test")) {
        return new Response(
          `<?xml version="1.0"?><transcript><text>Long enough caption line for acceptance</text></transcript>`,
          { status: 200 },
        );
      }
      return new Response("no", { status: 404 });
    };
    const out = await fetchYouTubeCaptions("dQw4w9WgXcQ", { fetch: fakeFetch });
    expect(out?.source).toBe("youtube_captions");
    expect(out?.transcript).toContain("Long enough caption");
  });

  it("returns null when no caption tracks", async () => {
    const html = `var ytInitialPlayerResponse = ${JSON.stringify({ captions: {} })};`;
    const fakeFetch: typeof fetch = async () => new Response(html, { status: 200 });
    expect(await fetchYouTubeCaptions("dQw4w9WgXcQ", { fetch: fakeFetch })).toBeNull();
  });
});
