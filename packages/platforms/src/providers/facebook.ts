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
 * Facebook — NATIVE (Path B, no-KYC), authenticated. FB login-walls anonymous
 * browsers and bans accounts, so it draws from the AccountPool: our own stealth
 * browser, seeded with a pooled account's session and pinned to a sticky
 * residential exit, loads the page and FB's own JS fires the `/api/graphql/`
 * feed queries — we capture those and map them. No signer, no `doc_id` to forge.
 *
 * FB's GraphQL is the messiest of the platforms: many same-URL `/api/graphql/`
 * calls, story nodes wrapped several ways, feedback counts under rotating keys,
 * and sometimes newline-delimited JSON. So the mappers WALK the tree and collect
 * story nodes structurally rather than following a fixed path, and the provider
 * captures ALL graphql pages (browserCaptureAll) and concatenates — surviving
 * FB's shape churn the same way the X provider does.
 *
 * VERIFIED here (pure, golden-fixture tested): URL classification and the
 * tree-walking mappers over representative payloads. Live capture needs a
 * logged-in pooled account and is smoke-only.
 */

const WWW = "https://www.facebook.com";

/** Path segments under facebook.com that are NOT page/profile slugs. */
const RESERVED = new Set([
  "watch",
  "marketplace",
  "groups",
  "events",
  "gaming",
  "photo",
  "photo.php",
  "story.php",
  "profile.php",
  "permalink.php",
  "sharer",
  "sharer.php",
  "login",
  "login.php",
  "recover",
  "help",
  "settings",
  "messages",
  "notifications",
  "bookmarks",
  "pages",
  "api",
  "graphql",
  "ajax",
  "home.php",
  "policies",
]);

export type FbRoute =
  | { kind: "profile"; slug: string }
  | { kind: "profileId"; id: string }
  | { kind: "post"; slug: string; postId: string };

/** Classify a Facebook URL by path/query shape; null for shapes we don't route. */
export function classifyFacebook(url: string): FbRoute | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (!(host === "facebook.com" || host.endsWith(".facebook.com"))) return null;
  const path = u.pathname.replace(/\/+$/, "");

  // profile.php?id=123 (numeric-id profiles)
  if (path === "/profile.php") {
    const id = u.searchParams.get("id");
    return id ? { kind: "profileId", id } : null;
  }
  // /<slug>/posts/<id>
  const post = path.match(/^\/([A-Za-z0-9.]+)\/posts\/([A-Za-z0-9]+)$/);
  if (post) return { kind: "post", slug: post[1]!, postId: post[2]! };
  // /<slug>  (a page or username)
  const profile = path.match(/^\/([A-Za-z0-9.]+)$/);
  if (profile && !RESERVED.has(profile[1]!.toLowerCase())) {
    return { kind: "profile", slug: profile[1]! };
  }
  return null;
}

/* ---------------------------------------------------------------------- *
 * Tree-walking story collector — structural, wrapper-agnostic.
 * ---------------------------------------------------------------------- */

interface FbCount {
  count?: number;
  total_count?: number;
}
interface FbFeedback {
  reaction_count?: FbCount;
  reactors?: FbCount;
  comment_rendering_instance?: { comments?: FbCount };
  comments_count_summary_renderer?: { feedback?: { comment_count?: FbCount } };
  total_comment_count?: number;
  share_count?: FbCount;
  reshares?: FbCount;
}
interface FbStory {
  __typename?: string;
  post_id?: string;
  id?: string;
  creation_time?: number;
  message?: { text?: string } | null;
  actors?: Array<{ name?: string; id?: string }>;
  wwwURL?: string;
  url?: string;
  feedback?: FbFeedback;
}

function isStory(o: unknown): o is FbStory {
  if (!o || typeof o !== "object") return false;
  const s = o as FbStory;
  const hasId = typeof s.post_id === "string" || (s.__typename === "Story" && typeof s.id === "string");
  const hasContent = (s.message != null && typeof s.message === "object") || s.feedback != null;
  return hasId && hasContent;
}

function countOf(c: FbCount | undefined): number | undefined {
  if (!c) return undefined;
  if (typeof c.count === "number") return c.count;
  if (typeof c.total_count === "number") return c.total_count;
  return undefined;
}

/** Recursively collect every story node in a graphql payload, deduped by id. */
export function collectStories(value: unknown): FbStory[] {
  const out: FbStory[] = [];
  const seen = new Set<string>();
  const visit = (v: unknown, depth: number) => {
    if (depth > 40 || v === null || typeof v !== "object") return;
    if (isStory(v)) {
      const s = v as FbStory;
      const id = s.post_id ?? s.id ?? "";
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(s);
      }
    }
    if (Array.isArray(v)) {
      for (const item of v) visit(item, depth + 1);
    } else {
      for (const item of Object.values(v as Record<string, unknown>)) visit(item, depth + 1);
    }
  };
  visit(value, 0);
  return out;
}

function reactionCount(f: FbFeedback | undefined): number | undefined {
  return countOf(f?.reaction_count) ?? countOf(f?.reactors);
}
function commentCount(f: FbFeedback | undefined): number | undefined {
  return (
    countOf(f?.comment_rendering_instance?.comments) ??
    countOf(f?.comments_count_summary_renderer?.feedback?.comment_count) ??
    (typeof f?.total_comment_count === "number" ? f.total_comment_count : undefined)
  );
}
function shareCount(f: FbFeedback | undefined): number | undefined {
  return countOf(f?.share_count) ?? countOf(f?.reshares);
}

/** Map one collected story to a record. */
export function mapStory(s: FbStory): PlatformRecord | null {
  const id = s.post_id ?? s.id ?? "";
  if (id.length === 0) return null;
  const actor = Array.isArray(s.actors) ? s.actors[0] : undefined;
  const url = s.wwwURL ?? s.url;
  const fields: Record<string, unknown> = {
    text: s.message?.text,
    actorName: actor?.name,
    reactionCount: reactionCount(s.feedback),
    commentCount: commentCount(s.feedback),
    shareCount: shareCount(s.feedback),
  };
  return {
    id,
    ...(url ? { url } : {}),
    fields,
    createdAt: isoFromEpochSec(s.creation_time),
  };
}

/** Map a graphql payload (or several) to post records. Never throws. */
export function mapFeed(json: unknown, limit?: number): PlatformRecord[] {
  const out: PlatformRecord[] = [];
  for (const s of collectStories(json)) {
    const rec = mapStory(s);
    if (!rec) continue;
    out.push(rec);
    if (limit && out.length >= limit) break;
  }
  return out;
}

interface FbPageNode {
  __typename?: string;
  id?: string;
  name?: string;
  url?: string;
  fan_count?: number;
  followers?: { count?: number };
  category_name?: string;
}

/**
 * Recursively find the first Page/User PROFILE node. Requires a name AND a
 * profile-identifying field (fan/follower count, category, or url) — NOT just
 * `name` + `__typename:"Page"`, because a feed story's `actors[0]` is exactly
 * `{__typename:"Page", name}` with no such field, and FB fires many `/api/graphql/`
 * calls, so the first captured response is often a feed. Matching the actor stub
 * returned a name-only "profile"; this rejects it so the real page node is found.
 */
export function findPageNode(value: unknown, depth = 0): FbPageNode | null {
  if (depth > 40 || value === null || typeof value !== "object") return null;
  const o = value as FbPageNode & Record<string, unknown>;
  if (
    typeof o.name === "string" &&
    (typeof o.fan_count === "number" ||
      typeof o.followers?.count === "number" ||
      typeof o.category_name === "string" ||
      typeof o.url === "string")
  ) {
    return o;
  }
  const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  for (const child of children) {
    const found = findPageNode(child, depth + 1);
    if (found) return found;
  }
  return null;
}

/** Map a page/profile payload to a single profile record. Never throws. */
export function mapFbProfile(json: unknown): PlatformRecord[] {
  const node = findPageNode(json);
  if (!node || typeof node.name !== "string" || node.name.length === 0) return [];
  const fields: Record<string, unknown> = {
    name: node.name,
    category: node.category_name,
    fanCount: typeof node.fan_count === "number" ? node.fan_count : undefined,
    followerCount: typeof node.followers?.count === "number" ? node.followers.count : undefined,
  };
  return [{ id: node.id ?? node.name, ...(node.url ? { url: node.url } : {}), fields }];
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function targetUrl(route: FbRoute | null, input: Record<string, unknown> | undefined): string | null {
  if (route?.kind === "profile") return `${WWW}/${route.slug}`;
  if (route?.kind === "post") return `${WWW}/${route.slug}`;
  if (route?.kind === "profileId") return `${WWW}/profile.php?id=${route.id}`;
  const slug = typeof input?.slug === "string" ? input.slug : undefined;
  if (slug) return `${WWW}/${slug}`;
  const id = typeof input?.id === "string" ? input.id : undefined;
  if (id) return `${WWW}/profile.php?id=${id}`;
  return null;
}

export const facebookProvider: PlatformProvider = {
  id: "facebook",
  capabilities: ["profile", "posts"],
  // FB authwalls/anti-bots the normal waterfall; cold-start at the specialist rung.
  shortCircuits: true,

  matches(url) {
    const h = hostOf(url);
    return h === "facebook.com" || (h?.endsWith(".facebook.com") ?? false);
  },

  capabilityForUrl(url: string): PlatformCapability | null {
    const route = classifyFacebook(url);
    if (!route) return null;
    // A bare page/profile URL means that page's POSTS in the URL-addressed ladder;
    // the profile record is reached via directly-addressed hypercrawl_platform.
    return "posts";
  },

  async fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
    const route = req.url ? classifyFacebook(req.url) : null;
    const url = targetUrl(route, req.input);
    if (!url) return null;

    if (req.capability === "profile") {
      // FB fires many /api/graphql/ calls; the page node may not be in the first
      // one, so search across all captured pages (and don't accept a feed's actor
      // stub — findPageNode requires a real profile field).
      if (ctx.browserCaptureAll) {
        const pages = await ctx.browserCaptureAll(url, "/api/graphql/", 6);
        for (const p of pages) {
          const records = mapFbProfile(p);
          if (records.length > 0) return { kind: "profile", records, costUsd: 0, engine: "native" };
        }
      }
      if (ctx.browserCapture) {
        const json = await ctx.browserCapture(url, "/api/graphql/");
        const records = json ? mapFbProfile(json) : [];
        if (records.length > 0) return { kind: "profile", records, costUsd: 0, engine: "native" };
      }
      return null;
    }
    if (req.capability === "posts") {
      // Prefer paginated capture: collect every graphql feed page while scrolling.
      if (ctx.browserCaptureAll) {
        const pages = await ctx.browserCaptureAll(url, "/api/graphql/", 6);
        const records = dedupeById(pages.flatMap((p) => mapFeed(p)));
        if (records.length > 0) {
          return {
            kind: "posts",
            records: req.limit ? records.slice(0, req.limit) : records,
            costUsd: 0,
            engine: "native",
          };
        }
      }
      if (ctx.browserCapture) {
        const json = await ctx.browserCapture(url, "/api/graphql/");
        if (json) {
          const records = mapFeed(json, req.limit);
          if (records.length > 0) return { kind: "posts", records, costUsd: 0, engine: "native" };
        }
      }
      return null;
    }
    return null;
  },
};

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
