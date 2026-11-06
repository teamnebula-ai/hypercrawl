import type {
  PlatformCapability,
  PlatformProvider,
  PlatformRecord,
  PlatformResult,
  PlatformRequest,
  PlatformContext,
  ReadAsk,
} from "../types.js";
import { mapXPublicPost, mapXPublicPosts, mapXPublicProfile, recordsHtml } from "./x-public.js";

/**
 * X / Twitter — NATIVE (Path B, no-KYC). Two routes, picked per read by
 * ctx.routeRead (see ReadRoute): `direct` reads the public page logged out with no
 * proxy (x-public.ts); `protected` is HyperCrawl's OWN stealth
 * browser through a residential proxy: navigate to the profile, let X's JS run
 * its guest/authenticated GraphQL, and intercept the response. We never
 * reverse-engineer the signed transaction-id header — we capture what the page
 * fetches.
 *
 *   posts   — intercept the profile timeline GraphQL XHR: `UserTweets`, or
 *             `UserOriginalsTimeline`, the name X switched to in October 2026.
 *   profile — intercept the `UserByScreenName` GraphQL XHR (the user).
 *
 * X's GraphQL is DEEPLY nested and instruction/entry-structured (pinned entries,
 * conversation modules, cursors), and the tweet payload is wrapped several ways
 * (`Tweet`, `TweetWithVisibilityResults`). So the mappers WALK the tree and
 * collect every tweet/user result structurally rather than following a brittle
 * fixed path — that survives X's frequent timeline-shape churn.
 *
 * VERIFIED here (pure, golden-fixture tested): URL classification and the
 * tree-walking mappers over representative GraphQL payloads. Live capture needs
 * a residential IP / logged-in session and is smoke-only.
 */

const WEB = "https://x.com";

/** Paths under x.com/<x> that are NOT handles. */
const RESERVED = new Set([
  "home",
  "explore",
  "search",
  "notifications",
  "messages",
  "settings",
  "compose",
  "hashtag",
  "i",
  "intent",
  "login",
  "logout",
  "signup",
  "account",
  "tos",
  "privacy",
  "about",
  "download",
  "share",
]);

export type XRoute =
  | { kind: "profile"; handle: string }
  | { kind: "tweet"; handle: string; tweetId: string };

/** Classify an x.com / twitter.com URL by path shape; null for unrouted shapes. */
export function classifyX(url: string): XRoute | null {
  let host: string;
  let path: string;
  try {
    const u = new URL(url);
    host = u.hostname.toLowerCase();
    if (!/(^|\.)(x|twitter)\.com$/.test(host)) return null;
    path = u.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
  const tweet = path.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)$/);
  if (tweet) return { kind: "tweet", handle: tweet[1]!, tweetId: tweet[2]! };
  const profile = path.match(/^\/([A-Za-z0-9_]{1,15})$/);
  if (profile && !RESERVED.has(profile[1]!.toLowerCase())) {
    return { kind: "profile", handle: profile[1]! };
  }
  return null;
}

/* ---------------------------------------------------------------------- *
 * Tree-walking collectors — structural, wrapper-agnostic.
 * ---------------------------------------------------------------------- */

interface XLegacyTweet {
  id_str?: string;
  full_text?: string;
  created_at?: string;
  favorite_count?: number;
  retweet_count?: number;
  reply_count?: number;
  quote_count?: number;
  lang?: string;
  is_quote_status?: boolean;
  entities?: { hashtags?: Array<{ text?: string }>; urls?: Array<{ expanded_url?: string }> };
  extended_entities?: { media?: Array<{ type?: string }> };
  retweeted_status_result?: unknown;
}
interface XTweetResult {
  __typename?: string;
  rest_id?: string;
  tweet?: XTweetResult; // TweetWithVisibilityResults wrapper
  legacy?: XLegacyTweet;
  core?: { user_results?: { result?: { legacy?: { screen_name?: string; name?: string }; core?: { screen_name?: string; name?: string } } } };
  /** Long posts: `legacy.full_text` stops near 280 characters; the whole post lives here. */
  note_tweet?: { note_tweet_results?: { result?: { text?: string } } };
  quoted_status_result?: { result?: XTweetResult };
  card?: { legacy?: { binding_values?: Array<{ key?: string; value?: { string_value?: string } }> } };
}

/** Unwrap a TweetWithVisibilityResults into the inner tweet result. */
function unwrapTweet(o: XTweetResult): XTweetResult {
  return o.tweet && typeof o.tweet === "object" ? o.tweet : o;
}

function isTweetResult(o: unknown): o is XTweetResult {
  if (!o || typeof o !== "object") return false;
  const t = unwrapTweet(o as XTweetResult);
  const legacy = t.legacy;
  return !!legacy && typeof legacy === "object" && typeof legacy.full_text === "string";
}

/** Recursively collect every tweet result in a GraphQL payload, deduped by id. */
export function collectTweetResults(value: unknown): XTweetResult[] {
  const out: XTweetResult[] = [];
  const seen = new Set<string>();
  const visit = (v: unknown, depth: number) => {
    if (depth > 40 || v === null || typeof v !== "object") return;
    if (isTweetResult(v)) {
      const t = unwrapTweet(v as XTweetResult);
      const id = t.rest_id ?? t.legacy?.id_str ?? "";
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(t);
      }
      // STOP here — do NOT descend into a matched tweet. A timeline tweet nests the
      // ORIGINAL it retweets/quotes (retweeted_status_result / quoted_status_result),
      // each with its own legacy.full_text authored by a DIFFERENT account; walking
      // into them would pull those foreign posts into this user's `posts` set.
      return;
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

function hashtagsOf(legacy: XLegacyTweet): string[] {
  const tags = legacy.entities?.hashtags;
  return Array.isArray(tags)
    ? tags.map((t) => t?.text).filter((t): t is string => typeof t === "string" && t.length > 0)
    : [];
}

function toIso(twitterDate: unknown): string | undefined {
  if (typeof twitterDate !== "string") return undefined;
  const ms = Date.parse(twitterDate); // "Wed Oct 10 20:19:24 +0000 2018" parses natively
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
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

/** How many capture pages to request for a desired record limit (~20/page). */
function pagesForLimit(limit: number | undefined): number {
  return limit ? Math.min(10, Math.max(1, Math.ceil(limit / 20))) : 3;
}

/** The whole post: the long-form text when X split it out, else `full_text`. */
function fullText(t: XTweetResult): string | undefined {
  const note = t.note_tweet?.note_tweet_results?.result?.text;
  return typeof note === "string" && note.length > 0 ? note : t.legacy?.full_text;
}

/** X moved screen_name from user.legacy to user.core in October 2026; read both. */
function authorOf(t: XTweetResult): string | undefined {
  const user = t.core?.user_results?.result;
  return user?.core?.screen_name ?? user?.legacy?.screen_name;
}

/**
 * What a reader needs besides the words: media, links, the link card and the quoted post.
 * A post that says "watch below" is unusable on its own; consumers decide with these fields.
 */
function contextOf(t: XTweetResult): Record<string, unknown> {
  const legacy = t.legacy ?? {};
  const media = legacy.extended_entities?.media ?? [];
  const urls = legacy.entities?.urls ?? [];
  const card = t.card?.legacy?.binding_values ?? [];
  const cardValue = (key: string) => card.find((b) => b?.key === key)?.value?.string_value;
  const quoted = t.quoted_status_result?.result ? unwrapTweet(t.quoted_status_result.result) : undefined;
  return {
    mediaTypes: media.map((m) => m?.type).filter((m): m is string => typeof m === "string"),
    urls: urls.map((u) => u?.expanded_url).filter((u): u is string => typeof u === "string"),
    isRetweet: !!legacy.retweeted_status_result,
    ...(cardValue("title") ? { cardTitle: cardValue("title") } : {}),
    ...(cardValue("description") ? { cardDescription: cardValue("description") } : {}),
    ...(legacy.is_quote_status ? { isQuote: true } : {}),
    ...(quoted && fullText(quoted) ? { quotedText: fullText(quoted) } : {}),
    ...(quoted && authorOf(quoted) ? { quotedScreenName: authorOf(quoted) } : {}),
  };
}

/** Map a collected tweet result to a record. */
export function mapTweet(t: XTweetResult): PlatformRecord | null {
  const legacy = t.legacy;
  if (!legacy) return null;
  const id = t.rest_id ?? legacy.id_str ?? "";
  if (id.length === 0) return null;
  const screenName = authorOf(t);
  const fields: Record<string, unknown> = {
    text: fullText(t),
    screenName,
    favoriteCount: legacy.favorite_count,
    retweetCount: legacy.retweet_count,
    replyCount: legacy.reply_count,
    quoteCount: legacy.quote_count,
    lang: legacy.lang,
    hashtags: hashtagsOf(legacy),
    ...contextOf(t),
  };
  return {
    id,
    ...(screenName ? { url: `${WEB}/${screenName}/status/${id}` } : {}),
    fields,
    ...(toIso(legacy.created_at) ? { createdAt: toIso(legacy.created_at) } : {}),
  };
}

/**
 * The profile timeline request, under either name. X loads a logged-in profile's
 * posts through `UserOriginalsTimeline` since October 2026 and still serves
 * `UserTweets` in places; both payloads carry the same tweet results.
 */
export const TIMELINE_QUERY = "UserTweets|UserOriginalsTimeline";

/** Map a `UserTweets` (or any timeline) payload to post records. Never throws. */
export function mapUserTweets(json: unknown, limit?: number): PlatformRecord[] {
  const out: PlatformRecord[] = [];
  for (const t of collectTweetResults(json)) {
    const rec = mapTweet(t);
    if (!rec) continue;
    out.push(rec);
    if (limit && out.length >= limit) break;
  }
  return out;
}

interface XUserLegacy {
  screen_name?: string;
  name?: string;
  description?: string;
  followers_count?: number;
  friends_count?: number;
  statuses_count?: number;
  favourites_count?: number;
  verified?: boolean;
  location?: string;
  created_at?: string;
}
interface XUserResult {
  __typename?: string;
  rest_id?: string;
  is_blue_verified?: boolean;
  legacy?: XUserLegacy;
  core?: { screen_name?: string; name?: string; created_at?: string };
  profile_bio?: { description?: string };
  relationship_counts?: { followers?: number; following?: number };
  tweet_counts?: { tweets?: number };
  action_counts?: { favorites_count?: number };
  location?: { location?: string };
  verification?: { verified?: boolean };
}

/** Recursively find a User result in either the old legacy or current core shape. */
export function findUserResult(value: unknown, depth = 0): XUserResult | null {
  if (depth > 40 || value === null || typeof value !== "object") return null;
  const o = value as XUserResult & Record<string, unknown>;
  if (
    (o.__typename === "User" || typeof o.rest_id === "string") &&
    (typeof o.legacy?.screen_name === "string" || typeof o.core?.screen_name === "string")
  ) {
    return o;
  }
  const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  for (const child of children) {
    const found = findUserResult(child, depth + 1);
    if (found) return found;
  }
  return null;
}

/** Map a `UserByScreenName` payload to a single profile record. Never throws. */
export function mapXProfile(json: unknown): PlatformRecord[] {
  const user = findUserResult(json);
  if (!user) return [];
  const legacy = user.legacy;
  const screenName = user.core?.screen_name ?? legacy?.screen_name ?? "";
  if (screenName.length === 0) return [];
  const fields: Record<string, unknown> = {
    handle: screenName,
    name: user.core?.name ?? legacy?.name,
    description: user.profile_bio?.description ?? legacy?.description,
    followerCount: user.relationship_counts?.followers ?? legacy?.followers_count,
    followingCount: user.relationship_counts?.following ?? legacy?.friends_count,
    tweetCount: user.tweet_counts?.tweets ?? legacy?.statuses_count,
    likeCount: user.action_counts?.favorites_count ?? legacy?.favourites_count,
    verified: user.is_blue_verified ?? user.verification?.verified ?? legacy?.verified,
    location: user.location?.location ?? legacy?.location,
  };
  const createdAt = toIso(user.core?.created_at ?? legacy?.created_at);
  return [
    {
      id: user.rest_id ?? screenName,
      url: `${WEB}/${screenName}`,
      fields,
      ...(createdAt ? { createdAt } : {}),
    },
  ];
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The logged-out route. Returns the result, null to stop without spending, or
 * undefined to carry on to the signed-in capture. The router sees a read twice
 * when the first direct attempt finds nothing, so it can weigh that evidence.
 */
async function readDirect(
  req: PlatformRequest,
  ctx: PlatformContext,
  handle: string,
  profileUrl: string,
  tweetId: string | undefined,
): Promise<PlatformResult | null | undefined> {
  if (!ctx.routeRead || !ctx.directRenderHtml) return undefined;
  const postId = req.capability === "posts" ? tweetId : undefined;
  const url = postId ? `${profileUrl}/status/${postId}` : profileUrl;
  const ask: ReadAsk = {
    platform: "x",
    capability: req.capability,
    url,
    ...(req.limit ? { limit: req.limit } : {}),
    ...(req.purpose ? { purpose: req.purpose } : {}),
  };
  if ((await ctx.routeRead(ask)) === "protected") return undefined;

  let html: string | null = null;
  let error: string | undefined;
  try {
    html = await ctx.directRenderHtml(url);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const map = req.capability === "profile" ? mapXPublicProfile : mapXPublicPosts;
  const found = !html ? [] : postId ? mapXPublicPost(html, handle, postId) : map(html, handle);
  const failure = error ? { error } : {};
  ctx.onRead?.({ platform: "x", capability: req.capability, url, route: "direct", records: found.length, ...failure });
  if (found.length > 0) {
    const records = req.limit ? found.slice(0, req.limit) : found;
    return { kind: req.capability, records, html: recordsHtml(records), costUsd: 0, engine: "direct" };
  }
  if ((await ctx.routeRead({ ...ask, directResult: { records: 0, ...failure } })) === "protected") return undefined;
  ctx.onUnavailable?.(`x direct read found nothing${error ? ` (${error})` : ""}; the protected route was not used`);
  return null;
}

export const xProvider: PlatformProvider = {
  id: "x",
  capabilities: ["profile", "posts"],
  // X authwalls/anti-bots the normal waterfall; cold-start at the specialist rung.
  shortCircuits: true,

  matches(url) {
    const h = hostOf(url);
    return h === "x.com" || h === "twitter.com" || (h?.endsWith(".x.com") ?? false) || (h?.endsWith(".twitter.com") ?? false);
  },

  capabilityForUrl(url: string): PlatformCapability | null {
    const route = classifyX(url);
    if (!route) return null;
    // A bare /handle profile URL means the account's POSTS in the URL-addressed
    // ladder; the profile record is reached via directly-addressed hypercrawl_platform.
    return "posts";
  },

  async fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
    const route = req.url ? classifyX(req.url) : null;
    const handle =
      (route?.kind === "profile" ? route.handle : route?.kind === "tweet" ? route.handle : undefined) ??
      (typeof req.input?.handle === "string" ? req.input.handle : undefined);
    if (!handle) return null;
    // The paginated path (browserCaptureAll) is preferred and doesn't require browserCapture.
    const profileUrl = `${WEB}/${handle}`;

    if (req.capability === "profile" || req.capability === "posts") {
      const direct = await readDirect(req, ctx, handle, profileUrl, route?.kind === "tweet" ? route.tweetId : undefined);
      if (direct !== undefined) return direct;
    }

    if (req.capability === "profile") {
      // A profile needs one UserByScreenName response; multi-page collection
      // waits for extra responses that never arrive on this route.
      if (ctx.browserCapture) {
        const json = await ctx.browserCapture(profileUrl, "UserByScreenName");
        const records = json ? mapXProfile(json) : [];
        if (records.length > 0) return { kind: "profile", records, costUsd: 0, engine: "native" };
      }
      if (ctx.browserCaptureAll) {
        const pages = await ctx.browserCaptureAll(profileUrl, "UserByScreenName", 1);
        for (const p of pages) {
          const records = mapXProfile(p);
          if (records.length > 0) return { kind: "profile", records, costUsd: 0, engine: "native" };
        }
      }
      return null;
    }
    if (req.capability === "posts") {
      // Paginated: collect several UserTweets pages while scrolling.
      if (ctx.browserCaptureAll) {
        const pages = await ctx.browserCaptureAll(profileUrl, TIMELINE_QUERY, pagesForLimit(req.limit));
        const records = dedupeById(pages.flatMap((p) => mapUserTweets(p)));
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
        const json = await ctx.browserCapture(profileUrl, TIMELINE_QUERY);
        if (json) {
          const records = mapUserTweets(json, req.limit);
          if (records.length > 0) return { kind: "posts", records, costUsd: 0, engine: "native" };
        }
      }
      return null;
    }
    return null;
  },
};
