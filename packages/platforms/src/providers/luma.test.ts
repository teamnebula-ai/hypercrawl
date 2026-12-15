import { describe, it, expect, vi } from "vitest";
import { lumaProvider, parseLumaPublicEvent } from "./luma.js";
import { checkProviderShape, checkResultShape } from "../test-helpers/conformance.js";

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
  "organizer": {"@type":"Person","name":"Ada", "email":"ada@example.com"}
}
</script>
</head><body></body></html>`;

const NEXT_DATA_EVENT = `<!doctype html>
<html><head><script id="__NEXT_DATA__" type="application/json">
{"props":{"pageProps":{"event":{"api_id":"evt_123","name":"AI Builders","start_at":"2026-09-01T18:30:00-04:00","guest_count":42,"geo_address_json":{"city":"New York","private_phone":"212-555-0100"},"hosts":[{"name":"Grace Hopper","title":"Host","company":"Navy","email":"grace@example.com","avatar_url":"https://cdn.example/grace.png"}],"visible_guests":[{"name":"Linus","company":"Linux Foundation","phone":"555"},{"displayName":"Ada","profileUrl":"https://lu.ma/u/ada","emailAddress":"ada@example.com"}]}}}}
</script></head></html>`;

const META_EVENT = `<!doctype html>
<html><head>
<meta property="og:title" content="Launch Night &amp; Demo">
<meta name="description" content="Public page summary.">
<meta property="og:image" content="https://images.example/demo.png">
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
  it("extracts public event metadata from JSON-LD and strips contact fields", () => {
    const record = parseLumaPublicEvent(JSON_LD_EVENT, "https://lu.ma/founder-dinner")!;
    expect(record.id).toBe("https://lu.ma/founder-dinner");
    expect(record.fields.title).toBe("Founder Dinner");
    expect(record.fields.description).toBe("Private operators dinner.");
    expect(record.fields.startAt).toBe("2026-08-20T22:00:00.000Z");
    expect(record.fields.location).toEqual({ "@type": "Place", name: "NYC" });
    expect(record.fields.publicPeople).toEqual([{ name: "Ada" }]);
    expect(JSON.stringify(record.fields)).not.toContain("ada@example.com");
  });

  it("extracts public event metadata, people, counts, and locations from Next.js page data", () => {
    const record = parseLumaPublicEvent(NEXT_DATA_EVENT, "https://lu.ma/ai-builders")!;
    expect(record.id).toBe("evt_123");
    expect(record.fields.title).toBe("AI Builders");
    expect(record.fields.attendeeCount).toBe(42);
    expect(record.fields.startAt).toBe("2026-09-01T22:30:00.000Z");
    expect(record.fields.location).toEqual({ city: "New York" });
    expect(record.fields.publicPeople).toEqual([
      { name: "Grace Hopper", title: "Host", company: "Navy", avatarUrl: "https://cdn.example/grace.png" },
      { name: "Linus", company: "Linux Foundation" },
      { name: "Ada", profileUrl: "https://lu.ma/u/ada" },
    ]);
    expect(JSON.stringify(record.fields)).not.toMatch(/email|phone|example\.com/i);
  });

  it("falls back to public meta tags", () => {
    const record = parseLumaPublicEvent(META_EVENT, "https://lu.ma/demo")!;
    expect(record.id).toBe("https://lu.ma/demo");
    expect(record.fields.title).toBe("Launch Night & Demo");
    expect(record.fields.description).toBe("Public page summary.");
    expect(record.fields.image).toBe("https://images.example/demo.png");
  });

  it("returns null when no event metadata is public", () => {
    expect(parseLumaPublicEvent("<html><body>empty</body></html>", "https://lu.ma/x")).toBeNull();
  });
});

describe("lumaProvider.fetch", () => {
  it("returns structured public event metadata at zero cost with browser-like headers", async () => {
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
    expect(f.mock.calls[0]![1].headers.accept).toContain("text/html");
    expect(f.mock.calls[0]![1].headers["accept-language"]).toBe("en-US,en;q=0.9");
  });

  it("supports direct addressing through input.eventUrl and input.url", async () => {
    const f = vi.fn().mockResolvedValue(okText(JSON_LD_EVENT));
    const byEventUrl = await lumaProvider.fetch(
      { capability: "events", input: { eventUrl: "https://lu.ma/founder-dinner" } },
      { fetch: f as unknown as typeof fetch },
    );
    const byUrl = await lumaProvider.fetch(
      { capability: "events", input: { url: "https://lu.ma/founder-dinner" } },
      { fetch: f as unknown as typeof fetch },
    );
    expect(byEventUrl!.records).toHaveLength(1);
    expect(byUrl!.records).toHaveLength(1);
    expect(f.mock.calls[0]![0]).toBe("https://lu.ma/founder-dinner");
    expect(f.mock.calls[1]![0]).toBe("https://lu.ma/founder-dinner");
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

  it("fails closed for owned guest export without explicit owned confirmation", async () => {
    const f = vi.fn();
    const r = await lumaProvider.fetch(
      { capability: "guests", input: { eventApiId: "evt_123" } },
      { cookieHeader: "luma_session=s", fetch: f as unknown as typeof fetch },
    );
    expect(r).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it("fails closed for owned guest export without session cookies", async () => {
    const f = vi.fn();
    const r = await lumaProvider.fetch(
      { capability: "guests", input: { eventApiId: "evt_123", owned: true } },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it("exports authenticated owned guests with emails when ownership is confirmed", async () => {
    const f = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        guests: [
          {
            guest_api_id: "g1",
            name: "Ada Lovelace",
            email: "ada@example.com",
            company: "Analytical Engines",
            approval_status: "approved",
            checked_in: true,
            registered_at: "2026-08-20T20:00:00Z",
            answers: { linkedin: "https://linkedin.com/in/ada", secret_token: "nope" },
          },
        ],
      }),
    } as Response);
    const r = await lumaProvider.fetch(
      { capability: "guests", input: { eventApiId: "evt_123", owned: true } },
      { cookieHeader: "luma_session=s", fetch: f as unknown as typeof fetch },
    );
    expect(r!.kind).toBe("guests");
    expect(r!.engine).toBe("native:authenticated");
    expect(r!.records).toHaveLength(1);
    expect(r!.records[0]).toEqual({
      id: "g1",
      createdAt: "2026-08-20T20:00:00.000Z",
      fields: {
        name: "Ada Lovelace",
        email: "ada@example.com",
        company: "Analytical Engines",
        approvalStatus: "approved",
        checkedIn: true,
        registeredAt: "2026-08-20T20:00:00.000Z",
        answers: { linkedin: "https://linkedin.com/in/ada" },
      },
    });
    expect(f.mock.calls[0]![0]).toContain("event_api_id=evt_123");
    expect(f.mock.calls[0]![1].headers.cookie).toBe("luma_session=s");
  });

  it("supports owned guest export through captured cookies, explicit guest URL, and limit", async () => {
    const f = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { guests: [{ id: "1", email: "a@x.io" }, { id: "2", email: "b@x.io" }] } }),
    } as Response);
    const r = await lumaProvider.fetch(
      {
        capability: "guests",
        input: { guestsUrl: "https://api.lu.ma/event/get-guests?event_api_id=evt_123", confirmOwned: true },
        limit: 1,
      },
      { cookies: [{ name: "luma_session", value: "s" }], fetch: f as unknown as typeof fetch },
    );
    expect(r!.records).toHaveLength(1);
    expect(r!.records[0]!.fields.email).toBe("a@x.io");
    expect(f.mock.calls[0]![1].headers.cookie).toBe("luma_session=s");
  });

  it("returns null on authenticated guest export 401/403", async () => {
    const f = vi.fn().mockResolvedValue({ ok: false, status: 403 } as Response);
    const r = await lumaProvider.fetch(
      { capability: "guests", input: { eventApiId: "evt_123", owned: true } },
      { cookieHeader: "luma_session=s", fetch: f as unknown as typeof fetch },
    );
    expect(r).toBeNull();
  });
});
