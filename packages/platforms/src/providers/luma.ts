import type {
  PlatformProvider,
  PlatformRecord,
  PlatformResult,
  PlatformRequest,
  PlatformContext,
} from "../types.js";

/**
 * Luma — NATIVE, public event metadata only.
 *
 * This intentionally does NOT scrape private community members or guest emails.
 * It reads public event pages and extracts event-level metadata that the page
 * itself exposes for unauthenticated viewers (JSON-LD, Next.js data, and meta
 * tags). Owned guest exports belong behind an explicit authenticated export
 * flow, not the public provider ladder.
 */

const LUMA_HOSTS = new Set(["lu.ma", "luma.com", "www.luma.com"]);

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textFromHtml(value: string): string {
  return value
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function attr(html: string, name: string, value: string, attrName = "content"): string | undefined {
  const re = new RegExp(
    `<meta[^>]+${name}=["']${value}["'][^>]+${attrName}=["']([^"']*)["'][^>]*>`,
    "i",
  );
  const m = html.match(re);
  return m?.[1] ? textFromHtml(m[1]) : undefined;
}

function scriptJson(html: string, id: string): unknown {
  const re = new RegExp(`<script[^>]+id=["']${id}["'][^>]*>([\\s\\S]*?)<\/script>`, "i");
  const raw = html.match(re)?.[1];
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function jsonLd(html: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(re)) {
    try {
      const parsed = JSON.parse(match[1]!.trim());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!isRecord(item)) continue;
        if (Array.isArray(item["@graph"])) {
          out.push(...item["@graph"].filter(isRecord));
        } else {
          out.push(item);
        }
      }
    } catch {
      // Ignore malformed embedded blobs; public pages sometimes carry ad JSON.
    }
  }
  return out;
}

function walk(value: unknown, visit: (obj: Record<string, unknown>) => boolean | void): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit);
    return;
  }
  if (!isRecord(value)) return;
  if (visit(value) === true) return;
  for (const child of Object.values(value)) walk(child, visit);
}

function firstString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return textFromHtml(value);
  }
  return undefined;
}

function firstNumber(obj: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return undefined;
}

function iso(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function eventish(obj: Record<string, unknown>): boolean {
  const type = obj["@type"];
  if (type === "Event") return true;
  if (Array.isArray(type) && type.includes("Event")) return true;
  return ["event", "api_id", "start_at", "start_time", "end_at", "geo_address_json"].some(
    (key) => key in obj,
  );
}

function compactEvent(obj: Record<string, unknown>, fallbackUrl: string): PlatformRecord | null {
  const id = firstString(obj, ["event_id", "api_id", "uid", "id", "slug"])
    ?? fallbackUrl;
  const url = firstString(obj, ["url", "event_url", "canonical_url"])
    ?? fallbackUrl;
  const name = firstString(obj, ["name", "title", "event_name"]);
  const description = firstString(obj, ["description", "summary"]);
  const start = iso(obj.startDate) ?? iso(obj.start_at) ?? iso(obj.start_time);
  const end = iso(obj.endDate) ?? iso(obj.end_at) ?? iso(obj.end_time);
  const attendeeCount = firstNumber(obj, [
    "guest_count",
    "attendee_count",
    "attendees_count",
    "public_guest_count",
  ]);

  const fields: Record<string, unknown> = {};
  if (name) fields.title = name;
  if (description) fields.description = description;
  if (start) fields.startAt = start;
  if (end) fields.endAt = end;
  if (attendeeCount !== undefined) fields.attendeeCount = attendeeCount;
  if (obj.location) fields.location = obj.location;
  if (obj.venue) fields.venue = obj.venue;
  if (obj.geo_address_json) fields.location = obj.geo_address_json;
  if (obj.host) fields.host = obj.host;
  if (obj.organizer) fields.organizer = obj.organizer;

  if (!name && !start && attendeeCount === undefined) return null;
  return { id, url, fields, createdAt: start };
}

export function parseLumaPublicEvent(html: string, url: string): PlatformRecord | null {
  for (const item of jsonLd(html)) {
    if (!eventish(item)) continue;
    const record = compactEvent(item, url);
    if (record) return record;
  }

  let found: PlatformRecord | null = null;
  walk(scriptJson(html, "__NEXT_DATA__"), (obj) => {
    if (found || !eventish(obj)) return found !== null;
    found = compactEvent(obj, url);
    return found !== null;
  });
  if (found) return found;

  const title = attr(html, "property", "og:title") ?? attr(html, "name", "twitter:title");
  const description =
    attr(html, "property", "og:description") ?? attr(html, "name", "description");
  if (!title && !description) return null;
  return {
    id: url,
    url,
    fields: {
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
    },
  };
}

export const lumaProvider: PlatformProvider = {
  id: "luma",
  capabilities: ["events"],
  shortCircuits: false,

  matches(url) {
    const h = hostOf(url);
    return h !== null && LUMA_HOSTS.has(h);
  },

  async fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
    if (req.capability !== "events") return null;
    const target = req.url ?? (typeof req.input?.eventUrl === "string" ? req.input.eventUrl : undefined);
    if (!target || !this.matches(target)) return null;

    const f = ctx.fetch ?? fetch;
    const res = await f(target, {
      headers: {
        accept: "text/html,application/xhtml+xml",
        "user-agent": "hypercrawl/0.0 (+https://teamnebula.ai)",
      },
    });
    if (!res.ok) return null;

    const record = parseLumaPublicEvent(await res.text(), target);
    if (!record) return null;
    return { kind: "events", records: [record], costUsd: 0, engine: "native" };
  },
};
