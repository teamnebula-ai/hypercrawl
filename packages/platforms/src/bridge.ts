import type {
  PlatformCapability,
  PlatformContext,
  PlatformRecord,
  PlatformRequest,
  PlatformResult,
} from "./types.js";

/**
 * The strangler BRIDGE. The migration is native-first: each provider tries its
 * own engine, and only when native yields nothing does it fall back to a
 * third-party actor (Apify) so the capability keeps working while native matures.
 * A platform's bridge is removed once its native engine clears the parity gate
 * (see parity.ts). This module is that fallback, factored out of the providers so
 * each one adds `?? bridgeFetch(id, req, ctx)` at its terminal null.
 *
 * Bright Data KYC-gates social, so the social bridges use Apify actors; LinkedIn
 * keeps its own in-provider Apify path (it predates this module). Every bridge is
 * inert without `ctx.apifyToken`, so the native-only deployment is unchanged.
 *
 * VERIFIED here (pure, golden-fixture tested): the actor runner's contract and
 * each adapter's item -> PlatformRecord mapper. The LIVE actor call is smoke-only
 * (it costs credits and hits a third party), exactly like the native live paths.
 */

/**
 * POST to an Apify actor and return its dataset items. Non-OK -> null (the actor
 * had nothing / is misconfigured — caller degrades), transport error THROWS
 * (a flake, not a definitive empty). Mirrors linkedin.ts's runActor.
 */
export async function runApifyActor(
  actor: string,
  body: unknown,
  token: string,
  fetchImpl?: typeof fetch,
): Promise<unknown[] | null> {
  const f = fetchImpl ?? fetch;
  const endpoint =
    `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items` +
    `?token=${encodeURIComponent(token)}`;
  const res = await f(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) return null;
  const items = (await res.json()) as unknown[];
  return Array.isArray(items) ? items : null;
}

/** Every own key with a defined value — the structured payload (never prose). */
function toFields(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

/** First defined value among candidate keys. */
function pick<T = unknown>(item: Record<string, unknown>, keys: string[]): T | undefined {
  for (const k of keys) {
    const v = item[k];
    if (v !== undefined && v !== null) return v as T;
  }
  return undefined;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Normalize a timestamp (ISO string or epoch seconds/ms) to ISO 8601, or undefined. */
function toIso(v: unknown): string | undefined {
  if (typeof v === "string") {
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
  }
  if (typeof v === "number" && Number.isFinite(v)) {
    // Heuristic: seconds vs milliseconds.
    const ms = v < 1e12 ? v * 1000 : v;
    return new Date(ms).toISOString();
  }
  return undefined;
}

/** Which username/handle/slug the request targets (URL route or direct input). */
function targetHandle(req: PlatformRequest): string | undefined {
  return (
    asString(req.input?.username) ??
    asString(req.input?.handle) ??
    asString(req.input?.slug) ??
    undefined
  );
}

/** A per-platform bridge: which actor to run, the input to send, and how to map items. */
export interface BridgeAdapter {
  /** Apify actor id (owner~name). */
  actor: string;
  /** Nominal USD cost estimate per run, for the metric axis. */
  costUsd: number;
  /** Build the actor input from the request (target URL/handle + limit). */
  input(req: PlatformRequest, handle: string): unknown;
  /** Map dataset items to records. Never throws; [] on a bad/foreign shape. */
  map(items: unknown[]): PlatformRecord[];
}

/** Coerce a dataset item to a record object, or null. */
function asItem(x: unknown): Record<string, unknown> | null {
  return x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null;
}

export const BRIDGE_ADAPTERS: Record<string, BridgeAdapter> = {
  // clockworks/tiktok-scraper — profile posts.
  tiktok: {
    actor: "clockworks~tiktok-scraper",
    costUsd: 0.01,
    input: (req, handle) => ({ profiles: [handle], resultsPerPage: req.limit ?? 30 }),
    map: (items) => {
      const out: PlatformRecord[] = [];
      for (const raw of items) {
        const it = asItem(raw);
        if (!it) continue;
        const id = asString(pick(it, ["id"]));
        if (!id) continue;
        const author = asItem(it.authorMeta) ?? {};
        const uniqueId = asString(pick(author, ["name", "nickName"]));
        out.push({
          id,
          ...(asString(it.webVideoUrl) ? { url: asString(it.webVideoUrl)! } : {}),
          fields: {
            ...toFields(it),
            desc: pick(it, ["text", "desc"]),
            stats: {
              playCount: asNumber(pick(it, ["playCount"])),
              diggCount: asNumber(pick(it, ["diggCount"])),
              commentCount: asNumber(pick(it, ["commentCount"])),
              shareCount: asNumber(pick(it, ["shareCount"])),
            },
            ...(uniqueId ? { authorUniqueId: uniqueId } : {}),
          },
          ...(toIso(pick(it, ["createTimeISO", "createTime"])) ? { createdAt: toIso(pick(it, ["createTimeISO", "createTime"]))! } : {}),
        });
      }
      return out;
    },
  },

  // apify/instagram-scraper — profile posts.
  instagram: {
    actor: "apify~instagram-scraper",
    costUsd: 0.01,
    input: (req, handle) => ({
      directUrls: [`https://www.instagram.com/${handle}/`],
      resultsType: "posts",
      resultsLimit: req.limit ?? 30,
    }),
    map: (items) => {
      const out: PlatformRecord[] = [];
      for (const raw of items) {
        const it = asItem(raw);
        if (!it) continue;
        const id = asString(pick(it, ["id", "shortCode"]));
        if (!id) continue;
        const shortcode = asString(pick(it, ["shortCode", "shortcode"]));
        out.push({
          id,
          ...(shortcode ? { url: `https://www.instagram.com/p/${shortcode}/` } : asString(it.url) ? { url: asString(it.url)! } : {}),
          fields: {
            ...toFields(it),
            caption: pick(it, ["caption"]),
            likeCount: asNumber(pick(it, ["likesCount", "likes"])),
            commentCount: asNumber(pick(it, ["commentsCount", "comments"])),
            isVideo: pick(it, ["type"]) === "Video" || asNumber(pick(it, ["videoViewCount"])) !== undefined,
          },
          ...(toIso(pick(it, ["timestamp"])) ? { createdAt: toIso(pick(it, ["timestamp"]))! } : {}),
        });
      }
      return out;
    },
  },

  // apidojo/tweet-scraper — user timeline.
  x: {
    actor: "apidojo~tweet-scraper",
    costUsd: 0.01,
    input: (req, handle) => ({ from: handle, maxItems: req.limit ?? 30 }),
    map: (items) => {
      const out: PlatformRecord[] = [];
      for (const raw of items) {
        const it = asItem(raw);
        if (!it) continue;
        const id = asString(pick(it, ["id", "id_str"]));
        if (!id) continue;
        const author = asItem(pick(it, ["author"])) ?? {};
        const screenName = asString(pick(author, ["userName", "screen_name"]));
        out.push({
          id,
          ...(asString(it.url) ? { url: asString(it.url)! } : screenName ? { url: `https://x.com/${screenName}/status/${id}` } : {}),
          fields: {
            ...toFields(it),
            text: pick(it, ["text", "full_text"]),
            favoriteCount: asNumber(pick(it, ["likeCount", "favorite_count"])),
            retweetCount: asNumber(pick(it, ["retweetCount", "retweet_count"])),
            replyCount: asNumber(pick(it, ["replyCount", "reply_count"])),
            ...(screenName ? { screenName } : {}),
          },
          ...(toIso(pick(it, ["createdAt", "created_at"])) ? { createdAt: toIso(pick(it, ["createdAt", "created_at"]))! } : {}),
        });
      }
      return out;
    },
  },

  // apify/facebook-posts-scraper — page posts.
  facebook: {
    actor: "apify~facebook-posts-scraper",
    costUsd: 0.01,
    input: (req, handle) => ({
      startUrls: [{ url: `https://www.facebook.com/${handle}` }],
      resultsLimit: req.limit ?? 30,
    }),
    map: (items) => {
      const out: PlatformRecord[] = [];
      for (const raw of items) {
        const it = asItem(raw);
        if (!it) continue;
        const id = asString(pick(it, ["postId", "facebookId", "id"]));
        if (!id) continue;
        out.push({
          id,
          ...(asString(pick(it, ["url", "postUrl"])) ? { url: asString(pick(it, ["url", "postUrl"]))! } : {}),
          fields: {
            ...toFields(it),
            text: pick(it, ["text", "message"]),
            reactionCount: asNumber(pick(it, ["likes", "reactionCount"])),
            commentCount: asNumber(pick(it, ["comments", "commentCount"])),
            shareCount: asNumber(pick(it, ["shares", "shareCount"])),
          },
          ...(toIso(pick(it, ["time", "timestamp", "date"])) ? { createdAt: toIso(pick(it, ["time", "timestamp", "date"]))! } : {}),
        });
      }
      return out;
    },
  },
};

/**
 * Native-failed fallback: run the platform's Apify bridge and map the result.
 * Returns null (INAPPLICABLE) when no token is configured, no adapter exists for
 * the platform, no target handle is resolvable, or the actor returns nothing —
 * so the caller's `nativeResult ?? bridgeFetch(...)` degrades cleanly to null.
 */
export async function bridgeFetch(
  platform: string,
  req: PlatformRequest,
  ctx: PlatformContext,
): Promise<PlatformResult | null> {
  if (!ctx.apifyToken) return null;
  const adapter = BRIDGE_ADAPTERS[platform];
  if (!adapter) return null;
  const handle = targetHandle(req);
  if (!handle) return null;

  const items = await runApifyActor(adapter.actor, adapter.input(req, handle), ctx.apifyToken, ctx.fetch);
  if (!items || items.length === 0) return null;
  const records = adapter.map(items);
  if (records.length === 0) return null;
  const capability: PlatformCapability = req.capability;
  return {
    kind: capability,
    records: req.limit ? records.slice(0, req.limit) : records,
    costUsd: adapter.costUsd,
    engine: `apify:${adapter.actor}`,
  };
}
