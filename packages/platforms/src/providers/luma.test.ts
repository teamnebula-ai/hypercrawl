import { describe, it, expect, vi } from "vitest";
import { lumaProvider, parseLumaPublicEvent } from "./luma.js";
import { checkProviderShape, checkResultShape } from "../conformance.js";

const JSON_LD_EVENT = `<!doctype html>
<html><head>
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "Event",
  "name": "Founder Dinner",
  "description": "Private operators dinner.",
  "startDate": "2026-08-20T22:00:00.000Z",
  "endDate": "2026-08-21T01:00:00.000Z",
  "url": "https://lu.ma/founder-dinner",
  "location": {"@type":"Place","name":"NYC"},
  "organizer": {"@type":"Person","name":"Ada"}
}
</script>
</head><body></body></html>`;

const NEXT_DATA_EVENT = `<!doctype html>
<html><head><script id="__NEXT_DATA__" type="application/json">
{"props":{"pageProps":{"event":{"api_id":"evt_123","name":"AI Builders","start_at":"2026-09-01T18:30:00-04:00","guest_count":42,"geo_address_json":{"city":"New York"}}}}}
</script></head></html>`;

const META_EVENT = `<!doctype html>
<html><head>
<meta property="og:title" content="Launch Night &amp; Demo">
<meta name="description" content="Public page summary.">
</head></html>`;

const okText = (body: string): Response =>
  ({ ok: true, status: 200, text: async () => body }) as unknown as Response;

describe("lumaProvider conformance", () => {
  it("satisfies the provider shape", () => {
    expect(checkProviderShape(lumaProvider)).toEqual([]);
  });

  it("does not short-circuit the acquire ladder", () => {
    expect(lumaProvider.shortCircuits === true).toBe(false);
  });
});

describe("lumaProvider.matches", () => {
  it("matches public Luma event hosts", () => {
    expect(lumaProvider.matches("https://lu.ma/founder-dinner")).toBe(true);
    expect(lumaProvider.matches("https://luma.com/events/demo")).toBe(true);
    expect(lumaProvider.matches("https://www.luma.com/events/demo")).toBe(true);
  });

  it("rejects unrelated community domains and malformed URLs", () => {
    expect(lumaProvider.matches("https://lumatech.com/community/members")).toBe(false);
    expect(lumaProvider.matches("not a url")).toBe(false);
  });
});

describe("parseLumaPublicEvent", () => {
  it("extracts public event metadata from JSON-LD", () => {
    const record = parseLumaPublicEvent(JSON_LD_EVENT, "https://lu.ma/founder-dinner")!;
    expect(record.id).toBe("https://lu.ma/founder-dinner");
    expect(record.fields.title).toBe("Founder Dinner");
    expect(record.fields.description).toBe("Private operators dinner.");
    expect(record.fields.startAt).toBe("2026-08-20T22:00:00.000Z");
    expect(record.fields.location).toEqual({ "@type": "Place", name: "NYC" });
    expect(record.fields.organizer).toEqual({ "@type": "Person", name: "Ada" });
  });

  it("extracts public event metadata from Next.js page data", () => {
    const record = parseLumaPublicEvent(NEXT_DATA_EVENT, "https://lu.ma/ai-builders")!;
    expect(record.id).toBe("evt_123");
    expect(record.fields.title).toBe("AI Builders");
    expect(record.fields.attendeeCount).toBe(42);
    expect(record.fields.startAt).toBe("2026-09-01T22:30:00.000Z");
    expect(record.fields.location).toEqual({ city: "New York" });
  });

  it("falls back to public meta tags", () => {
    const record = parseLumaPublicEvent(META_EVENT, "https://lu.ma/demo")!;
    expect(record.id).toBe("https://lu.ma/demo");
    expect(record.fields.title).toBe("Launch Night & Demo");
    expect(record.fields.description).toBe("Public page summary.");
  });

  it("returns null when no event metadata is public", () => {
    expect(parseLumaPublicEvent("<html><body>empty</body></html>", "https://lu.ma/x")).toBeNull();
  });
});

describe("lumaProvider.fetch", () => {
  it("returns structured public event metadata at zero cost", async () => {
    const f = vi.fn().mockResolvedValue(okText(JSON_LD_EVENT));
    const r = await lumaProvider.fetch(
      { capability: "events", url: "https://lu.ma/founder-dinner" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(checkResultShape(r!)).toEqual([]);
    expect(r!.kind).toBe("events");
    expect(r!.engine).toBe("native");
    expect(r!.costUsd).toBe(0);
    expect(r!.records[0]!.fields.title).toBe("Founder Dinner");
  });

  it("supports direct addressing through input.eventUrl", async () => {
    const f = vi.fn().mockResolvedValue(okText(JSON_LD_EVENT));
    const r = await lumaProvider.fetch(
      { capability: "events", input: { eventUrl: "https://lu.ma/founder-dinner" } },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r!.records).toHaveLength(1);
    expect(f.mock.calls[0]![0]).toBe("https://lu.ma/founder-dinner");
  });

  it("returns null for unsupported capabilities or non-OK responses", async () => {
    const f = vi.fn().mockResolvedValue({ ok: false, status: 404 } as Response);
    expect(
      await lumaProvider.fetch(
        { capability: "posts", url: "https://lu.ma/founder-dinner" },
        { fetch: f as unknown as typeof fetch },
      ),
    ).toBeNull();
    expect(
      await lumaProvider.fetch(
        { capability: "events", url: "https://lu.ma/founder-dinner" },
        { fetch: f as unknown as typeof fetch },
      ),
    ).toBeNull();
  });
});
