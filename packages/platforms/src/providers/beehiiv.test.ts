import { describe, it, expect, vi } from "vitest";
import { beehiivProvider, parseRssItems } from "./beehiiv.js";
import { checkProviderShape, checkResultShape } from "../test-helpers/conformance.js";

const RSS = `<?xml version="1.0"?>
<rss version="2.0"><channel>
  <title>Demo Letter</title>
  <item>
    <title>First Post</title>
    <link>https://demo.beehiiv.com/p/first-post</link>
    <guid>abc-123</guid>
    <pubDate>Tue, 05 Aug 2026 10:00:00 GMT</pubDate>
    <description>A summary.</description>
  </item>
  <item>
    <title>Second &amp; Last</title>
    <link>https://demo.beehiiv.com/p/second</link>
    <guid>def-456</guid>
    <pubDate>Wed, 06 Aug 2026 10:00:00 GMT</pubDate>
    <description>More.</description>
  </item>
</channel></rss>`;

const okText = (body: string): Response =>
  ({ ok: true, status: 200, text: async () => body }) as unknown as Response;

describe("beehiivProvider conformance", () => {
  it("satisfies the provider shape", () => {
    expect(checkProviderShape(beehiivProvider)).toEqual([]);
  });

  // beehiiv pages are publicly fetchable, so the acquire ladder must NOT
  // short-circuit to rung 6 for them: a 404/non-listing path would become a hard
  // failure where the normal (cheaper) waterfall succeeds.
  it("does not declare shortCircuits (publicly fetchable, no authwall)", () => {
    expect(beehiivProvider.shortCircuits === true).toBe(false);
  });
});

describe("parseRssItems", () => {
  it("extracts one record per item with structured fields", () => {
    const recs = parseRssItems(RSS);
    expect(recs).toHaveLength(2);
    expect(recs[0]!.id).toBe("abc-123");
    expect(recs[0]!.url).toBe("https://demo.beehiiv.com/p/first-post");
    expect(recs[0]!.fields.title).toBe("First Post");
    expect(recs[0]!.createdAt).toBe("2026-08-05T10:00:00.000Z");
  });

  it("decodes XML entities in titles", () => {
    expect(parseRssItems(RSS)[1]!.fields.title).toBe("Second & Last");
  });

  it("falls back to the link when guid is absent", () => {
    const noGuid = RSS.replace(/<guid>[^<]*<\/guid>/g, "");
    expect(parseRssItems(noGuid)[0]!.id).toBe("https://demo.beehiiv.com/p/first-post");
  });

  it("returns an empty array for a feed with no items", () => {
    expect(parseRssItems("<rss><channel></channel></rss>")).toEqual([]);
  });

  it("drops an item with neither guid nor link (no id) instead of emitting id:''", () => {
    const noId = "<rss><channel><item><title>Orphan</title></item></channel></rss>";
    const recs = parseRssItems(noId);
    expect(recs).toEqual([]);
    // and every emitted record is conformant (non-empty id)
    expect(recs.every((r) => r.id.length > 0)).toBe(true);
  });
});

describe("beehiivProvider.matches", () => {
  it("matches beehiiv.com subdomains", () => {
    expect(beehiivProvider.matches("https://demo.beehiiv.com/p/x")).toBe(true);
    expect(beehiivProvider.matches("https://www.beehiiv.com")).toBe(true);
  });

  it("rejects other hosts and malformed URLs", () => {
    expect(beehiivProvider.matches("https://example.com")).toBe(false);
    expect(beehiivProvider.matches("nope")).toBe(false);
  });
});

describe("beehiivProvider.fetch", () => {
  it("fetches the feed and returns structured posts at zero cost", async () => {
    const f = vi.fn().mockResolvedValue(okText(RSS));
    const r = await beehiivProvider.fetch(
      { capability: "posts", url: "https://demo.beehiiv.com/p/first-post" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(checkResultShape(r!)).toEqual([]);
    expect(r!.engine).toBe("native");
    expect(r!.costUsd).toBe(0);
    expect(r!.records).toHaveLength(2);
    expect(f.mock.calls[0]![0]).toBe("https://demo.beehiiv.com/feed");
  });

  it("honors the caller's limit", async () => {
    const f = vi.fn().mockResolvedValue(okText(RSS));
    const r = await beehiivProvider.fetch(
      { capability: "posts", url: "https://demo.beehiiv.com/", limit: 1 },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r!.records).toHaveLength(1);
  });

  it("returns null on a non-OK feed response", async () => {
    const f = vi.fn().mockResolvedValue({ ok: false, status: 404 } as Response);
    const r = await beehiivProvider.fetch(
      { capability: "posts", url: "https://demo.beehiiv.com/" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r).toBeNull();
  });
});
