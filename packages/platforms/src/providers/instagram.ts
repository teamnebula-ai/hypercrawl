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
 * Instagram — NATIVE (Path B, no-KYC). Bright Data KYC-gates social, so IG is
 * served by HyperCrawl's OWN hardened browser through a commodity residential
 * proxy: the page's own JS establishes the session and IG delivers the profile
 * itself, so we never reverse-engineer a signer — we read what the page ships.
 *
 * TWO capture paths, ONE set of mappers:
 *   B1 (primary, robust)  — `ctx.browserRenderHtml`: get the rendered document
 *      and parse the profile JSON EMBEDDED in a `<script type="application/json">`
 *      blob. IG ships the profile + first page of media inline on every load,
 *      even when the XHR path is IP-gated, so this is the reliable path.
 *   B2 (secondary, pagination) — `ctx.browserCapture`: intercept the
 *      `/api/v1/users/web_profile_info/` (or `/api/graphql`) XHR whose body
 *      carries `data.user`. Used when the embedded blob is absent.
 *
 * VERIFIED here (pure, golden-fixture tested): URL classification, the embedded
 * JSON extractor, and the `user` -> PlatformRecord mappers across BOTH of IG's
 * observed node shapes (classic GraphQL `edge_*` and the newer `xdt_*`/REST).
 * The live browser capture needs a residential IP and is smoke-only.
 */

const WEB = "https://www.instagram.com";

/** Paths under instagram.com/<x>/ that are NOT usernames. */
const RESERVED = new Set([
  "p",
  "reel",
  "reels",
  "tv",
  "stories",
  "explore",
  "accounts",
  "direct",
  "about",
  "developer",
  "legal",
  "privacy",
  "api",
  "graphql",
  "web",
  "ajax",
  "s",
  "challenge",
  "emails",
  "session",
]);

export type IgRoute =
  | { kind: "profile"; username: string }
  | { kind: "post"; shortcode: string };

/** Classify an Instagram URL by path shape; null for shapes we don't route. */
export function classifyInstagram(url: string): IgRoute | null {
  let path: string;
  try {
    const u = new URL(url);
    if (!(u.hostname === "instagram.com" || u.hostname.endsWith(".instagram.com"))) return null;
    path = u.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
  const post = path.match(/^\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)$/);
  if (post) return { kind: "post", shortcode: post[1]! };
  const profile = path.match(/^\/([A-Za-z0-9._]+)$/);
  if (profile && !RESERVED.has(profile[1]!.toLowerCase())) {
    return { kind: "profile", username: profile[1]! };
  }
  return null;
}

/* ---------------------------------------------------------------------- *
 * Shape normalization: IG's timeline node comes in two flavors.
 * ---------------------------------------------------------------------- */

interface CountEdge {
  count?: number;
}
/** Classic GraphQL / web_profile_info node. */
interface IgClassicNode {
  id?: string;
  shortcode?: string;
  taken_at_timestamp?: number;
  is_video?: boolean;
  display_url?: string;
  thumbnail_src?: string;
  video_view_count?: number;
  edge_media_to_caption?: { edges?: Array<{ node?: { text?: string } }> };
  edge_liked_by?: CountEdge;
  edge_media_preview_like?: CountEdge;
  edge_media_to_comment?: CountEdge;
}
/** Newer xdt REST-in-graphql node. */
interface IgXdtNode {
  pk?: string;
  id?: string;
  code?: string;
  taken_at?: number;
  media_type?: number;
  like_count?: number;
  comment_count?: number;
  caption?: { text?: string } | null;
}

interface NormalizedPost {
  id: string;
  shortcode?: string;
  createdAt?: string;
  caption?: string;
  isVideo?: boolean;
  likeCount?: number;
  commentCount?: number;
  viewCount?: number;
  raw: Record<string, unknown>;
}

function firstCaption(node: IgClassicNode): string | undefined {
  const edges = node.edge_media_to_caption?.edges;
  const text = Array.isArray(edges) ? edges[0]?.node?.text : undefined;
  return typeof text === "string" ? text : undefined;
}

/** Normalize one timeline node (either shape) to a flat shape; null if unusable. */
export function normalizePost(node: unknown): NormalizedPost | null {
  if (!node || typeof node !== "object") return null;
  const raw = node as Record<string, unknown>;
  const classic = node as IgClassicNode;
  const xdt = node as IgXdtNode;

  // id: classic uses `id` (a long pk_shortcode string); xdt uses `pk`/`id`.
  const id =
    (typeof classic.id === "string" && classic.id) ||
    (typeof xdt.pk === "string" && xdt.pk) ||
    "";
  const shortcode =
    (typeof classic.shortcode === "string" && classic.shortcode) ||
    (typeof xdt.code === "string" && xdt.code) ||
    undefined;
  if (!id && !shortcode) return null;

  const ts =
    typeof classic.taken_at_timestamp === "number"
      ? classic.taken_at_timestamp
      : typeof xdt.taken_at === "number"
        ? xdt.taken_at
        : undefined;

  const caption =
    firstCaption(classic) ??
    (xdt.caption && typeof xdt.caption === "object" && typeof xdt.caption.text === "string"
      ? xdt.caption.text
      : undefined);

  const likeCount =
    typeof classic.edge_liked_by?.count === "number"
      ? classic.edge_liked_by.count
      : typeof classic.edge_media_preview_like?.count === "number"
        ? classic.edge_media_preview_like.count
        : typeof xdt.like_count === "number"
          ? xdt.like_count
          : undefined;

  const commentCount =
    typeof classic.edge_media_to_comment?.count === "number"
      ? classic.edge_media_to_comment.count
      : typeof xdt.comment_count === "number"
        ? xdt.comment_count
        : undefined;

  const isVideo =
    typeof classic.is_video === "boolean"
      ? classic.is_video
      : typeof xdt.media_type === "number"
        ? xdt.media_type === 2
        : undefined;

  return {
    id: id || (shortcode as string),
    shortcode,
    createdAt: isoFromEpochSec(ts),
    caption,
    isVideo,
    likeCount,
    commentCount,
    viewCount: typeof classic.video_view_count === "number" ? classic.video_view_count : undefined,
    raw,
  };
}

/** The timeline edges array on a `user`, across shapes. */
function timelineNodes(user: Record<string, unknown>): unknown[] {
  const timeline = user.edge_owner_to_timeline_media as { edges?: unknown } | undefined;
  if (Array.isArray(timeline?.edges)) {
    return (timeline!.edges as Array<{ node?: unknown }>).map((e) => e?.node).filter(Boolean);
  }
  return [];
}

/** Map an IG `user` object to post records (its timeline media). Never throws. */
export function mapUserTimeline(user: unknown, limit?: number): PlatformRecord[] {
  if (!user || typeof user !== "object") return [];
  const nodes = timelineNodes(user as Record<string, unknown>);
  const out: PlatformRecord[] = [];
  for (const node of nodes) {
    const p = normalizePost(node);
    if (!p) continue;
    out.push({
      id: p.id,
      ...(p.shortcode ? { url: `${WEB}/p/${p.shortcode}/` } : {}),
      fields: {
        ...p.raw,
        shortcode: p.shortcode,
        caption: p.caption,
        isVideo: p.isVideo,
        likeCount: p.likeCount,
        commentCount: p.commentCount,
        ...(p.viewCount !== undefined ? { viewCount: p.viewCount } : {}),
      },
      ...(p.createdAt ? { createdAt: p.createdAt } : {}),
    });
    if (limit && out.length >= limit) break;
  }
  return out;
}

/** Read a count from the legacy `{count}` edge, else the flat numeric field. */
function countOf(edge: unknown, flat: unknown): number | undefined {
  const c = (edge as CountEdge | undefined)?.count;
  if (typeof c === "number") return c;
  return typeof flat === "number" ? flat : undefined;
}

/** Keep decimal strings lossless; numbers must still have exact precision. */
function profileIdentity(value: unknown): string | undefined {
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}

/** Map an IG `user` object to a single profile record. Never throws. */
export function mapProfile(user: unknown): PlatformRecord[] {
  if (!user || typeof user !== "object") return [];
  const u = user as Record<string, unknown>;
  const username = typeof u.username === "string" ? u.username : "";
  if (username.length === 0) return [];
  // IG ships two shapes: the legacy `edge_*: {count}` graph and the current
  // flat `follower_count`/`following_count`/`media_count`. Read the edge first
  // (older captures still carry it), then fall back to the flat field.
  const followers = countOf(u.edge_followed_by, u.follower_count);
  const following = countOf(u.edge_follow, u.following_count);
  const posts = countOf(u.edge_owner_to_timeline_media, u.media_count);
  const fields: Record<string, unknown> = {
    username,
    fullName: u.full_name,
    biography: u.biography,
    isVerified: u.is_verified,
    isPrivate: u.is_private,
    externalUrl: u.external_url,
    profilePicUrl: u.profile_pic_url_hd ?? u.profile_pic_url,
    followerCount: typeof followers === "number" ? followers : undefined,
    followingCount: typeof following === "number" ? following : undefined,
    postCount: typeof posts === "number" ? posts : undefined,
  };
  // Namespace the fallback so a numeric username cannot masquerade as an ID.
  const id = profileIdentity(u.id ?? u.pk) ?? `username:${username}`;
  return [{ id, url: `${WEB}/${username}/`, fields }];
}

/* ---------------------------------------------------------------------- *
 * Embedded-JSON extraction (Path B1).
 * ---------------------------------------------------------------------- */

/**
 * Deep-scan a parsed JSON value for the first object that looks like an IG
 * profile `user` (has `username` AND a timeline/edge shape). IG nests this under
 * several rotating keys (`data.user`, `graphql.user`, deep inside a `require`
 * bootstrap array), so a key-agnostic structural search survives their churn.
 */
export function findUserObject(value: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 24 || value === null || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.username === "string" &&
    ("edge_owner_to_timeline_media" in obj ||
      "edge_followed_by" in obj ||
      "follower_count" in obj ||
      "media_count" in obj ||
      "biography" in obj)
  ) {
    return obj;
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === "object") {
      const found = findUserObject(v, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Extract the IG `user` object embedded in a rendered profile page's HTML.
 * Scans `<script type="application/json">` blobs (IG's current transport) and
 * the legacy `window._sharedData = {...}` / `__additionalDataLoaded('...',{...})`
 * forms. Returns the `user` object or null. Pure over an HTML string.
 */
/*
 * REGEX BOUNDS ARE DELIBERATE — do not "simplify" them back to `+` or `*`.
 *
 * Every regex below runs over HTML fetched from Instagram through a proxy, i.e.
 * fully attacker-influenced input. Unbounded quantifiers next to a literal
 * (`[^>]*>`, `[\d.,]+\s+Followers`) backtrack polynomially: a page carrying a
 * long run of commas or non-`>` bytes that never completes the match makes the
 * matcher quadratic in input size and stalls the worker. CodeQL flagged six of
 * these as js/polynomial-redos. The upper bounds are far above any real value
 * (a follower count is never 24 characters), so matching behaviour on genuine
 * pages is unchanged.
 */
export function extractEmbeddedUser(html: string): Record<string, unknown> | null {
  if (typeof html !== "string" || html.length === 0) return null;

  // 1) <script type="application/json" ...>{...}</script> blobs.
  //
  // An INDEX SCAN, not one paired regex. The paired form
  //   /<script[^>]*type=...[^>]*>([\s\S]*?)<\/script>/gi
  // is quadratic on hostile input and bounding its quantifiers does not fix it:
  // every unclosed `<script type="application/json">` sends the lazy body group
  // scanning to end-of-input, and there is one such scan per start position.
  // CodeQL flags precisely that (js/polynomial-redos, "many repetitions of
  // <script type=\"application/json\">a"). indexOf is linear and cannot
  // backtrack, so this removes the failure class instead of raising a ceiling.
  const openTag = /<script[^>]{0,400}>/gi;
  let om: RegExpExecArray | null;
  while ((om = openTag.exec(html)) !== null) {
    const tag = om[0];
    if (!/type=["']application\/json["']/i.test(tag)) continue;
    const start = om.index + tag.length;
    const close = html.indexOf("</script>", start);
    // Unclosed: no later tag can pair either, so stop rather than rescan.
    if (close === -1) break;
    // Never re-examine the body we just consumed.
    openTag.lastIndex = close;
    const body = html.slice(start, close).trim();
    if (!body || body[0] !== "{") continue;
    try {
      const user = findUserObject(JSON.parse(body));
      if (user) return user;
    } catch {
      /* not this blob */
    }
  }

  // 2) Legacy window._sharedData = {...};
  const shared = html.match(/window\._sharedData\s{0,10}=\s{0,10}(\{[\s\S]*?\})\s{0,10};<\/script>/);
  if (shared?.[1]) {
    try {
      const user = findUserObject(JSON.parse(shared[1]));
      if (user) return user;
    } catch {
      /* ignore */
    }
  }

  return null;
}

/**
 * Parse IG's meta description, e.g.
 * `104M Followers, 96 Following, 4,889 Posts - See Instagram photos and ...`.
 *
 * This is the ONLY place a profile's post count appears in a logged-out render:
 * the embedded JSON carries `all_media_count: null`. Follower/following counts
 * here are ABBREVIATED ("104M"), so they are lossy and must never displace the
 * exact values from the JSON -- they are used only to fill a gap.
 */
export function extractMetaCounts(html: string): {
  followers?: number;
  following?: number;
  posts?: number;
} {
  if (typeof html !== "string" || html.length === 0) return {};
  const metas = html.match(/<meta[^>]{1,2000}>/gi) ?? [];
  for (const tag of metas) {
    if (!/og:description|name=["']description["']/i.test(tag)) continue;
    const content = tag.match(/content=["']([^"']*)["']/i)?.[1];
    if (!content) continue;
    const out: { followers?: number; following?: number; posts?: number } = {};
    const followers = content.match(/([\d.,]{1,24}[KMB]?)\s{1,8}Followers/i)?.[1];
    const following = content.match(/([\d.,]{1,24}[KMB]?)\s{1,8}Following/i)?.[1];
    const posts = content.match(/([\d.,]{1,24}[KMB]?)\s{1,8}Posts/i)?.[1];
    const f = parseCompactCount(followers);
    const g = parseCompactCount(following);
    const p = parseCompactCount(posts);
    if (f !== undefined) out.followers = f;
    if (g !== undefined) out.following = g;
    if (p !== undefined) out.posts = p;
    if (Object.keys(out).length > 0) return out;
  }
  return {};
}

/** `"4,889"` -> 4889, `"104M"` -> 104000000, `"1.2K"` -> 1200. */
export function parseCompactCount(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = raw.trim().match(/^([\d.,]+)([KMB])?$/i);
  if (!m) return undefined;
  const digits = m[1]!.replace(/,/g, "");
  const n = Number(digits);
  if (!Number.isFinite(n)) return undefined;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[(m[2] ?? "").toLowerCase()] ?? 1;
  return Math.round(n * mult);
}

/**
 * Fill counts the JSON did not carry from the page's meta description. Only
 * fills what is MISSING: the JSON values are exact, the meta ones abbreviated.
 */
function backfillFromMeta(records: PlatformRecord[], html: string | undefined): PlatformRecord[] {
  if (records.length === 0 || !html) return records;
  const meta = extractMetaCounts(html);
  if (meta.posts === undefined && meta.followers === undefined && meta.following === undefined) {
    return records;
  }
  return records.map((rec) => {
    const fields = { ...rec.fields } as Record<string, unknown>;
    if (fields.postCount === undefined && meta.posts !== undefined) fields.postCount = meta.posts;
    if (fields.followerCount === undefined && meta.followers !== undefined) {
      fields.followerCount = meta.followers;
    }
    if (fields.followingCount === undefined && meta.following !== undefined) {
      fields.followingCount = meta.following;
    }
    return { ...rec, fields };
  });
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export const instagramProvider: PlatformProvider = {
  id: "instagram",
  capabilities: ["profile", "posts"],
  // IG authwalls/anti-bots the normal waterfall, so cold-start at the specialist
  // rung (our own browser + residential proxy), never climb the cheap tiers.
  shortCircuits: true,

  matches(url) {
    const h = hostOf(url);
    return h === "instagram.com" || (h?.endsWith(".instagram.com") ?? false);
  },

  capabilityForUrl(url: string): PlatformCapability | null {
    const route = classifyInstagram(url);
    if (!route) return null;
    // A bare /user profile URL means the creator's POSTS in the URL-addressed
    // ladder (the media is the product); the profile record is reached via the
    // directly-addressed hypercrawl_platform `profile` capability.
    return "posts";
  },

  async fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
    const route = req.url ? classifyInstagram(req.url) : null;
    const username =
      (route?.kind === "profile" ? route.username : undefined) ??
      (typeof req.input?.username === "string" ? req.input.username : undefined);
    if (!username) return null;
    const profileUrl = `${WEB}/${username}/`;

    // Resolve a `user` object via B1 (embedded HTML, robust) then B2 (XHR).
    const resolved = await resolveUser(profileUrl, ctx);
    if (resolved) {
      const { user, html } = resolved;
      if (req.capability === "profile") {
        const records = backfillFromMeta(mapProfile(user), html);
        if (records.length > 0) return { kind: "profile", records, costUsd: 0, engine: "native" };
      }
      if (req.capability === "posts") {
        const records = mapUserTimeline(user, req.limit);
        if (records.length > 0) return { kind: "posts", records, costUsd: 0, engine: "native" };
      }
    }
    return null;
  },
};

/**
 * Try embedded-HTML first, then XHR interception; null if neither yields a user.
 * Returns the rendered HTML alongside the user when B1 produced it, because the
 * post count lives ONLY in the page's meta description (IG sends
 * `all_media_count: null` in the JSON), so the caller needs both to fill it in.
 */
async function resolveUser(
  profileUrl: string,
  ctx: PlatformContext,
): Promise<{ user: Record<string, unknown>; html?: string } | null> {
  if (ctx.browserRenderHtml) {
    const html = await ctx.browserRenderHtml(profileUrl);
    if (html) {
      const user = extractEmbeddedUser(html);
      if (user) return { user, html };
    }
  }
  if (ctx.browserCapture) {
    const json = await ctx.browserCapture(profileUrl, "/web_profile_info/");
    const user = json ? findUserObject(json) : null;
    if (user) return { user };
  }
  return null;
}
