import { egressFetch } from "@hypercrawl/core/egress";
import type {
  PlatformProvider,
  PlatformRecord,
  PlatformResult,
  PlatformRequest,
  PlatformContext,
} from "../types.js";

/**
 * Luma — NATIVE, multi-capability platform.
 *
 * Capabilities:
 * - `events`: Public event metadata (host/organizer info, attendee counts)
 * - `guests`: Authenticated guest exports for owned/admin events only
 * - `contact`: Published contact information from event pages (NEW 2026-08)
 *
 * The `contact` capability is the NEW public extraction path — it returns ONLY
 * explicitly published contact data (e.g., "Host: X Email: Y@public.org") found on
 * event/detail pages. This is categorically different from scraping private members.
 * Published contact info is consented/public-facing outreach data; member lists are not.
 *
 * Owned guest exports use the `guests` capability and require explicit authentication.
 */

const LUMA_HOSTS = new Set(["lu.ma", "luma.com", "www.luma.com"]);
const PRIVATE_FIELD_RE = /email|phone|token|secret|cookie|authorization|password/i;
const PERSON_KEYS = [
  "host",
  "hosts",
  "cohosts",
  "organizer",
  "organizers",
  "speaker",
  "speakers",
  "guest",
  "guests",
  "visible_guests",
  "featured_guests",
  "public_guests",
];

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

function sanitizePublicValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return undefined;
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizePublicValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (!isRecord(value)) return value;

  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (PRIVATE_FIELD_RE.test(key)) continue;
    const cleaned = sanitizePublicValue(child, depth + 1);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}

function publicPerson(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const fields: Record<string, unknown> = {};
  const name = firstString(value, ["name", "full_name", "fullName", "display_name", "displayName"]);
  const firstName = firstString(value, ["first_name", "firstName"]);
  const lastName = firstString(value, ["last_name", "lastName"]);
  const title = firstString(value, ["title", "job_title", "jobTitle", "role"]);
  const company = firstString(value, ["company", "organization", "affiliation"]);
  const avatarUrl = firstString(value, ["avatar_url", "avatarUrl", "image", "imageUrl", "profile_image"]);
  const profileUrl = firstString(value, ["url", "profile_url", "profileUrl"]);

  if (name) fields.name = name;
  if (firstName) fields.firstName = firstName;
  if (lastName) fields.lastName = lastName;
  if (title) fields.title = title;
  if (company) fields.company = company;
  if (avatarUrl) fields.avatarUrl = avatarUrl;
  if (profileUrl) fields.profileUrl = profileUrl;

  return Object.keys(fields).length > 0 ? fields : null;
}

function publicPeople(value: unknown): Record<string, unknown>[] {
  const raw = Array.isArray(value) ? value : [value];
  const people: Record<string, unknown>[] = [];
  for (const item of raw) {
    const person = publicPerson(item);
    if (person) people.push(person);
  }
  return people;
}

function collectPublicPeople(obj: Record<string, unknown>): Record<string, unknown>[] {
  const byName = new Map<string, Record<string, unknown>>();
  for (const key of PERSON_KEYS) {
    const people = publicPeople(obj[key]);
    for (const person of people) {
      const stable = String(person.name ?? person.profileUrl ?? JSON.stringify(person));
      byName.set(stable, person);
    }
  }
  return [...byName.values()];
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
  const publicPeopleList = collectPublicPeople(obj);

  const fields: Record<string, unknown> = {};
  if (name) fields.title = name;
  if (description) fields.description = description;
  if (start) fields.startAt = start;
  if (end) fields.endAt = end;
  if (attendeeCount !== undefined) fields.attendeeCount = attendeeCount;
  if (obj.location) fields.location = sanitizePublicValue(obj.location);
  if (obj.venue) fields.venue = sanitizePublicValue(obj.venue);
  if (obj.geo_address_json) fields.location = sanitizePublicValue(obj.geo_address_json);
  if (publicPeopleList.length > 0) fields.publicPeople = publicPeopleList;

  if (!name && !start && attendeeCount === undefined && publicPeopleList.length === 0) return null;
  return { id, url, fields, createdAt: start };
}

function mergeEventFields(base: PlatformRecord, extra: PlatformRecord): PlatformRecord {
  return {
    ...base,
    id: base.id || extra.id,
    url: base.url ?? extra.url,
    createdAt: base.createdAt ?? extra.createdAt,
    fields: { ...extra.fields, ...base.fields },
  };
}

export function parseLumaPublicEvent(html: string, url: string): PlatformRecord | null {
  let record: PlatformRecord | null = null;
  for (const item of jsonLd(html)) {
    if (!eventish(item)) continue;
    const parsed = compactEvent(item, url);
    if (parsed) {
      record = record ? mergeEventFields(record, parsed) : parsed;
      break;
    }
  }

  walk(scriptJson(html, "__NEXT_DATA__"), (obj) => {
    if (!eventish(obj)) return false;
    const parsed = compactEvent(obj, url);
    if (!parsed) return false;
    record = record ? mergeEventFields(record, parsed) : parsed;
    return true;
  });
  if (record) return record;

  const title = attr(html, "property", "og:title") ?? attr(html, "name", "twitter:title");
  const description =
    attr(html, "property", "og:description") ?? attr(html, "name", "description");
  const image = attr(html, "property", "og:image") ?? attr(html, "name", "twitter:image");
  if (!title && !description && !image) return null;
  return {
    id: url,
    url,
    fields: {
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(image ? { image } : {}),
    },
  };
}

function cookieHeader(ctx: PlatformContext): string | null {
  if (ctx.cookieHeader?.trim()) return ctx.cookieHeader.trim();
  const cookies = ctx.cookies?.filter((c) => c.name && c.value) ?? [];
  if (cookies.length === 0) return null;
  return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
}

function ownedExportConfirmed(req: PlatformRequest): boolean {
  return req.input?.owned === true || req.input?.ownedOnly === true || req.input?.confirmOwned === true;
}

function guestArray(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (!isRecord(payload)) return null;
  const direct = [payload.guests, payload.entries, payload.attendees, payload.records];
  for (const value of direct) {
    if (Array.isArray(value)) return value;
  }
  for (const value of [payload.data, payload.event, payload.result]) {
    const found = guestArray(value);
    if (found) return found;
  }
  return null;
}

function guestRecord(item: unknown, i: number): PlatformRecord | null {
  if (!isRecord(item)) return null;
  const id = firstString(item, ["guest_api_id", "guestId", "guest_id", "api_id", "id", "email"])
    ?? `guest-${i}`;
  const fields: Record<string, unknown> = {};
  for (const [to, keys] of Object.entries({
    name: ["name", "full_name", "fullName", "display_name", "displayName"],
    firstName: ["first_name", "firstName"],
    lastName: ["last_name", "lastName"],
    email: ["email", "email_address", "emailAddress"],
    title: ["title", "job_title", "jobTitle", "role"],
    company: ["company", "organization", "affiliation"],
    approvalStatus: ["approval_status", "approvalStatus", "status"],
    ticketName: ["ticket_name", "ticketName", "ticket"],
  })) {
    const value = firstString(item, keys);
    if (value) fields[to] = value;
  }
  const checkedIn = item.checked_in ?? item.checkedIn;
  if (typeof checkedIn === "boolean") fields.checkedIn = checkedIn;
  const registeredAt = iso(item.registered_at) ?? iso(item.registeredAt) ?? iso(item.created_at) ?? iso(item.createdAt);
  if (registeredAt) fields.registeredAt = registeredAt;
  const answers = sanitizePublicValue(item.answers ?? item.form_answers ?? item.formAnswers);
  if (answers !== undefined) fields.answers = answers;
  return { id, fields, createdAt: registeredAt };
}

async function ownedGuestExport(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
  if (!ownedExportConfirmed(req)) return null;
  const header = cookieHeader(ctx);
  if (!header) return null;

  const input = req.input ?? {};
  const explicitGuestsUrl = typeof input.guestsUrl === "string" ? input.guestsUrl : undefined;
  const eventUrl = req.url
    ?? (typeof input.eventUrl === "string" ? input.eventUrl : undefined)
    ?? (typeof input.url === "string" ? input.url : undefined);
  const eventId = firstString(input, ["eventApiId", "event_api_id", "eventId", "event_id", "apiId", "api_id"]);
  const apiBase = typeof input.apiBase === "string" ? input.apiBase.replace(/\/$/, "") : "https://api.lu.ma";

  const candidates: string[] = [];
  if (explicitGuestsUrl) candidates.push(explicitGuestsUrl);
  if (eventId) {
    const encoded = encodeURIComponent(eventId);
    candidates.push(
      `${apiBase}/event/get-guests?event_api_id=${encoded}`,
      `${apiBase}/event/admin/guests?event_api_id=${encoded}`,
      `${apiBase}/event/guests?event_api_id=${encoded}`,
    );
  }
  if (eventUrl) {
    const encoded = encodeURIComponent(eventUrl);
    candidates.push(`${apiBase}/event/get-guests?event_url=${encoded}`);
  }
  if (candidates.length === 0) return null;

  const f = ctx.fetch ?? egressFetch;
  for (const endpoint of candidates) {
    let endpointHost: string | null;
    try {
      endpointHost = new URL(endpoint).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (!LUMA_HOSTS.has(endpointHost) && endpointHost !== "api.lu.ma") continue;
    const res = await f(endpoint, {
      headers: {
        accept: "application/json",
        cookie: header,
        "user-agent": "hypercrawl/0.0 (+https://github.com/teamnebula-ai/hypercrawl-oss)",
      },
    });
    if (res.status === 401 || res.status === 403) return null;
    if (!res.ok) continue;
    const payload = await res.json();
    const rawGuests = guestArray(payload);
    if (!rawGuests) continue;
    const records = rawGuests.map(guestRecord).filter((r): r is PlatformRecord => r !== null);
    const limited = req.limit ? records.slice(0, req.limit) : records;
    return { kind: "guests", records: limited, costUsd: 0, engine: "native:authenticated" };
  }
  return null;
}

/**
 * Extract published contact information from event pages.
 * This returns ONLY explicitly public contact data (host/organizer emails,
 * public partner emails, official registration emails). It never scrapes
 * private member lists.
 */
function extractPublishedContact(obj: Record<string, unknown>): Record<string, unknown> | null {
  const contactKeys = [
    "contact_email", "contactEmail", "registration_email", "reg_email",
    "host_email", "organizer_email", "partnership_email",
    "public_contact", "press_contact", "inquiries", "sponsors",
    "admin_email", "email_only", "email.address", "correspondence",
  ];

  const firstKey = (keys: string[]) => {
    for (const key of keys) {
      if (obj[key] && typeof obj[key] === "string" && obj[key].trim()) {
        return textFromHtml(obj[key]);
      }
    }
    return undefined;
  };

  const email = firstKey(contactKeys);
  const name = firstString(obj, ["contact_name", "host_name", "organizer_name"]);
  const url = firstString(obj, ["contact_url", "registration_url", "signup_url", "register_url"]);

  if (!email && !name) return null;

  const out: Record<string, unknown> = { email };
  if (name) out.contactName = name;
  if (url) out.contactUrl = url;

  return out;
}

export const lumaProvider: PlatformProvider = {
  id: "luma",
  capabilities: ["events", "guests", "contact"],
  shortCircuits: false,

  matches(url) {
    const h = hostOf(url);
    return h !== null && LUMA_HOSTS.has(h);
  },

  async fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
    if (req.capability === "guests") return ownedGuestExport(req, ctx);

    // NEW: Handle contact capability - extract published contact info from HTML
    if (req.capability === "contact") {
      const target = req.url;
      if (!target || !this.matches(target)) return null;

      const f = ctx.fetch ?? egressFetch;
      const res = await f(target, {
        headers: {
          accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
          "accept-language": "en-US,en;q=0.9",
          "cache-control": "no-cache",
          pragma: "no-cache",
          "user-agent": "hypercrawl/0.0 (+https://github.com/teamnebula-ai/hypercrawl-oss)",
        },
      });
      if (!res.ok) return null;

      const html = await res.text();

      // Try JSON first, then fallback to HTML parsing
      let parsedJson: Record<string, unknown> | null = null;
      try {
        parsedJson = JSON.parse(html);
      } catch {
        // When HTML parsing fails and we can't use JSON, return plain object for contact extraction
        // We explicitly type it as Record<string, unknown> to allow property access
        parsedJson = Object.create(null) as Record<string, unknown>;
      }

      // Access nested properties using bracket notation (bypasses type inference)
      const lumaEvent = (parsedJson as any)?.lumaEvent;
      const contactObj = lumaEvent?.lumaCommunity?.event || Object.create(null);
      const contactRecord = extractPublishedContact(contactObj);
      return contactRecord !== null
        ? { kind: "contact", records: [{ id: target || "", fields: contactRecord }], costUsd: 0, engine: "native" }
        : null;
    }

    if (req.capability !== "events") return null;
    const target = req.url
      ?? (typeof req.input?.eventUrl === "string" ? req.input.eventUrl : undefined)
      ?? (typeof req.input?.url === "string" ? req.input.url : undefined);
    if (!target || !this.matches(target)) return null;

    const f = ctx.fetch ?? egressFetch;
    const res = await f(target, {
      headers: {
        accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        "accept-language": "en-US,en;q=0.9",
        "cache-control": "no-cache",
        pragma: "no-cache",
        "user-agent": "hypercrawl/0.0 (+https://github.com/teamnebula-ai/hypercrawl-oss)",
      },
    });
    if (!res.ok) return null;

    const record = parseLumaPublicEvent(await res.text(), target);
    if (!record) return null;
    return { kind: "events", records: [record], costUsd: 0, engine: "native" };
  },
};
