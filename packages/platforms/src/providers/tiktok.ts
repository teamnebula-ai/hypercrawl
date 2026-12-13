import { egressFetch } from "@hypercrawl/core/egress";
import type {
  PlatformCapability,
  PlatformProvider,
  PlatformRecord,
  PlatformResult,
  PlatformRequest,
  PlatformContext,
} from "../types.js";
import { isoFromEpochSec } from "./dates.js";

/**
 * TikTok — NATIVE (spec milestone 6), via the web API `/api/post/item_list/`
 * (a user's videos) and `/api/user/detail/` (profile). This replaces any
 * third-party actor with HyperCrawl's own engine.
 *
 * THE HARD PART — request signing — is deliberately factored OUT behind
 * `ctx.sign`. TikTok requires `X-Bogus` + `msToken` + `_signature` computed by
 * its own obfuscated JS, which rotates per app version and whose timestamps
 * expire in minutes (so signatures cannot be pre-generated). The real signer
 * executes that JS in a browser context and is the recurring maintenance
 * surface; it is injected so THIS module stays pure and testable. Without a
 * signer configured, `fetch` returns null (INAPPLICABLE) rather than firing an
 * unsigned request that TikTok will block.
 *
 * VERIFIED here (pure, golden-fixture tested): URL classification and the JSON
 * → PlatformRecord mappers. The signed two-step fetch (resolve secUid → list)
 * is structurally correct but smoke-only — it needs a live signer + residential
 * IP and cannot be asserted in CI.
 */

const API_BASE = "https://www.tiktok.com";

interface TikTokAuthor {
  id?: string;
  uniqueId?: string;
  nickname?: string;
  secUid?: string;
  verified?: boolean;
  signature?: string;
}
interface TikTokStats {
  diggCount?: number;
  shareCount?: number;
  commentCount?: number;
  playCount?: number;
  collectCount?: number;
}
interface TikTokItem {
  id?: string;
  desc?: string;
  createTime?: number;
  author?: TikTokAuthor;
  stats?: TikTokStats;
  music?: Record<string, unknown>;
  video?: Record<string, unknown>;
  textExtra?: Array<{ hashtagName?: string }>;
}

/** All own defined keys — the structured payload (never prose). */
function toFields(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) {
    if (k === "__proto__" || k === "constructor") continue;
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

function hashtagsOf(item: TikTokItem): string[] {
  return Array.isArray(item.textExtra)
    ? item.textExtra.map((t) => t?.hashtagName).filter((h): h is string => typeof h === "string" && h.length > 0)
    : [];
}

/** Dedupe records by id, preserving first-seen order. */
function dedupeById(records: PlatformRecord[]): PlatformRecord[] {
  const seen = new Set<string>();
  const out: PlatformRecord[] = [];
  for (const r of records) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
  }
  return out;
}

/** How many capture pages to request for a desired record limit (~30/page). */
function pagesForLimit(limit: number | undefined): number {
  return limit ? Math.min(10, Math.max(1, Math.ceil(limit / 30))) : 3;
}

/**
 * Map a `/api/post/item_list/` response to post records. Never throws on a bad
 * shape (a stale/blocked payload maps to []). Each record's canonical URL is the
 * video permalink; `fields` carries the full structured item (stats, author,
 * music, hashtags).
 */
export function mapItemList(json: unknown): PlatformRecord[] {
  const items = (json as { itemList?: unknown } | null)?.itemList;
  if (!Array.isArray(items)) return [];
  const out: PlatformRecord[] = [];
  for (const raw of items as TikTokItem[]) {
    const id = typeof raw?.id === "string" ? raw.id : "";
    if (id.length === 0) continue;
    const uniqueId = raw.author?.uniqueId;
    const fields = toFields(raw as unknown as Record<string, unknown>);
    fields.hashtags = hashtagsOf(raw);
    out.push({
      id,
      ...(uniqueId ? { url: `${API_BASE}/@${uniqueId}/video/${id}` } : {}),
      fields,
      createdAt: isoFromEpochSec(raw.createTime),
    });
  }
  return out;
}

/** Map a `/api/user/detail/` response to a single profile record. */
export function mapUserDetail(json: unknown): PlatformRecord[] {
  const info = (json as { userInfo?: { user?: TikTokAuthor; stats?: Record<string, unknown> } } | null)
    ?.userInfo;
  const user = info?.user;
  const uniqueId = typeof user?.uniqueId === "string" ? user.uniqueId : "";
  if (uniqueId.length === 0) return [];
  const fields = toFields({ ...(user as Record<string, unknown>), stats: info?.stats });
  return [{ id: user?.id ?? uniqueId, url: `${API_BASE}/@${uniqueId}`, fields }];
}

/** Extract a user's `secUid` from a `/api/user/detail/` response, or null. */
export function extractSecUid(userDetailJson: unknown): string | null {
  const secUid = (userDetailJson as { userInfo?: { user?: { secUid?: unknown } } } | null)?.userInfo
    ?.user?.secUid;
  return typeof secUid === "string" && secUid.length > 0 ? secUid : null;
}

export type TiktokRoute =
  | { kind: "profile"; username: string }
  | { kind: "video"; username: string; videoId: string };

/** Classify a TikTok URL by path shape; null for shapes we don't route. */
export function classifyTiktok(url: string): TiktokRoute | null {
  let path: string;
  try {
    const u = new URL(url);
    if (!(u.hostname === "tiktok.com" || u.hostname.endsWith(".tiktok.com"))) return null;
    path = u.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
  const video = path.match(/^\/@([^/]+)\/video\/(\d+)$/);
  if (video) return { kind: "video", username: video[1]!, videoId: video[2]! };
  const profile = path.match(/^\/@([^/]+)$/);
  if (profile) return { kind: "profile", username: profile[1]! };
  return null;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Build the unsigned item_list URL for a secUid (the signer adds X-Bogus/msToken). */
function itemListUrl(secUid: string, count: number): string {
  const p = new URLSearchParams({
    aid: "1988",
    count: String(count),
    cursor: "0",
    secUid,
  });
  return `${API_BASE}/api/post/item_list/?${p.toString()}`;
}

function userDetailUrl(username: string): string {
  const p = new URLSearchParams({ aid: "1988", uniqueId: username });
  return `${API_BASE}/api/user/detail/?${p.toString()}`;
}

async function signedJson(url: string, ctx: PlatformContext): Promise<unknown | null> {
  if (!ctx.sign) return null; // no signer configured -> INAPPLICABLE
  const signed = await ctx.sign(url);
  const f = ctx.fetch ?? egressFetch;
  const res = await f(signed, {
    headers: { accept: "application/json", ...(ctx.cookieHeader ? { cookie: ctx.cookieHeader } : {}) },
  });
  if (!res.ok) return null;
  return res.json();
}

export const tiktokProvider: PlatformProvider = {
  id: "tiktok",
  capabilities: ["profile", "posts"],
  // TikTok's web app gates the item_list API behind signing + anti-bot, so the
  // normal waterfall cannot reach it — cold-start at the specialist rung.
  shortCircuits: true,

  matches(url) {
    const h = hostOf(url);
    return h === "tiktok.com" || (h?.endsWith(".tiktok.com") ?? false);
  },

  capabilityForUrl(url: string): PlatformCapability | null {
    const route = classifyTiktok(url);
    if (!route) return null;
    // Both a /@user profile URL and a /@user/video URL resolve to the creator's
    // POSTS — the videos are the product, and that is what the URL-addressed
    // acquire ladder returns for a tiktok.com/@user page. The `profile`
    // (user-detail) capability is reached via directly-addressed hypercrawl_platform.
    return "posts";
  },

  async fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
    // Resolve the target username from a URL or direct input.
    const route = req.url ? classifyTiktok(req.url) : null;
    const username =
      route?.username ?? (typeof req.input?.username === "string" ? req.input.username : undefined);

    if (req.capability === "profile") {
      if (!username) return null;
      const json = await signedJson(userDetailUrl(username), ctx);
      if (!json) return null;
      const records = mapUserDetail(json);
      if (records.length === 0) return null;
      return { kind: "profile", records, costUsd: 0, engine: "native" };
    }

    if (req.capability === "posts") {
      // Path B, paginated: collect several item_list pages while scrolling.
      if (username && ctx.browserCaptureAll) {
        const pages = await ctx.browserCaptureAll(
          `${API_BASE}/@${username}`,
          "/api/post/item_list/",
          pagesForLimit(req.limit),
        );
        const records = dedupeById(pages.flatMap((p) => mapItemList(p)));
        if (records.length > 0) {
          return {
            kind: "posts",
            records: req.limit ? records.slice(0, req.limit) : records,
            costUsd: 0,
            engine: "native",
          };
        }
        // no pages captured -> fall through to single-shot / signed paths.
      }

      // Path B (no-KYC native): drive our OWN hardened browser to the profile and
      // let TikTok's JS sign + fetch item_list; capture that response. Preferred
      // when a browser capture is wired (a residential/mobile proxy is configured).
      if (ctx.browserCapture && username) {
        const captured = await ctx.browserCapture(`${API_BASE}/@${username}`, "/api/post/item_list/");
        if (captured) {
          const records = mapItemList(captured);
          return {
            kind: "posts",
            records: req.limit ? records.slice(0, req.limit) : records,
            costUsd: 0,
            engine: "native",
          };
        }
        // capture yielded nothing -> fall through to the signed-direct path below.
      }

      // Path A (signed direct API via ctx.sign): secUid drives item_list. Accept it
      // directly, else resolve it from the user-detail endpoint first (the real
      // two-step; one extra signed call).
      let secUid = typeof req.input?.secUid === "string" ? req.input.secUid : undefined;
      if (!secUid && username) {
        const detail = await signedJson(userDetailUrl(username), ctx);
        secUid = extractSecUid(detail) ?? undefined;
      }
      if (secUid) {
        const json = await signedJson(itemListUrl(secUid, req.limit ?? 30), ctx);
        if (json) {
          const records = mapItemList(json);
          return {
            kind: "posts",
            records: req.limit ? records.slice(0, req.limit) : records,
            costUsd: 0,
            engine: "native",
          };
        }
      }
      return null;
    }

    return null;
  },
};
