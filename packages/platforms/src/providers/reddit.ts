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
 * Reddit — NATIVE, via the public JSON representation available on every
 * listing URL (append `.json`). No auth, no browser, no metered call.
 *
 * The simplest of the seven providers, which is why it ships early: it proves
 * the contract end to end on BOTH entry points — URL-addressed and
 * directly-addressed (search, which has no URL to match on) — at no risk.
 */

const UA = "hypercrawl/0.0 (+https://github.com/teamnebula-ai/hypercrawl-oss)";

interface RedditChild {
  kind?: string;
  data?: Record<string, unknown>;
}

/**
 * Map a Reddit Listing payload to records. Never throws on a bad shape.
 *
 * A submission permalink's `.json` returns a TWO-ELEMENT ARRAY —
 * `[postListing, commentsListing]` — not a single `{data:{children:[…]}}`
 * object; Reddit puts the comments listing second. A bare listing (posts,
 * search) is a single object. Handle both.
 *
 * Which element of an array payload to take is CAPABILITY-dependent: the LAST
 * is the comments listing, the FIRST is the post itself. Taking the last
 * unconditionally made a `posts` acquire on a permalink return comments
 * labelled `kind:"posts"` and drop the post. `capability` defaults to
 * "comments" so existing direct callers keep the behavior they were written
 * against.
 */
export function mapListing(
  json: unknown,
  capability: PlatformCapability = "comments",
): PlatformRecord[] {
  const listing = Array.isArray(json)
    ? capability === "comments"
      ? json[json.length - 1]
      : json[0]
    : json;
  const children = (listing as { data?: { children?: unknown } } | null)?.data?.children;
  if (!Array.isArray(children)) return [];

  const out: PlatformRecord[] = [];
  for (const child of children as RedditChild[]) {
    const d = child?.data;
    if (!d || typeof d !== "object") continue;
    const id = typeof d.id === "string" ? d.id : "";
    if (id.length === 0) continue;

    const permalink = typeof d.permalink === "string" ? d.permalink : undefined;
    const createdUtc = typeof d.created_utc === "number" ? d.created_utc : undefined;

    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(d)) {
      if (k === "__proto__" || k === "constructor") continue;
      if (v !== undefined && v !== null) fields[k] = v;
    }

    out.push({
      id,
      url: permalink ? `https://www.reddit.com${permalink}` : undefined,
      fields,
      createdAt: isoFromEpochSec(createdUtc),
    });
  }
  return out;
}

/**
 * Map a Reddit `/user/<name>/about.json` payload (a `t2` account) to a single
 * profile record. Never throws on a bad shape.
 */
export function mapUserAbout(json: unknown): PlatformRecord[] {
  const d = (json as { data?: Record<string, unknown> } | null)?.data;
  if (!d || typeof d !== "object") return [];
  const name = typeof d.name === "string" ? d.name : "";
  if (name.length === 0) return [];
  const createdUtc = typeof d.created_utc === "number" ? d.created_utc : undefined;
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d)) {
    if (k === "__proto__" || k === "constructor") continue;
    if (v !== undefined && v !== null) fields[k] = v;
  }
  return [
    {
      id: typeof d.id === "string" ? d.id : name,
      url: `https://www.reddit.com/user/${name}`,
      fields,
      createdAt: isoFromEpochSec(createdUtc),
    },
  ];
}

/** Extract a Reddit username from a /user/<name> or /u/<name> URL, or null. */
export function redditUser(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const m = new URL(url).pathname.match(/^\/(?:user|u)\/([^/]+)/);
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}

/**
 * Why Reddit refused a request, for ctx.onUnavailable. Names the path only, not
 * the query string. A 403 is Reddit blocking unauthenticated `.json` from the
 * calling IP (measured 2026-10-10 from a production host on both search.json and a
 * subreddit listing); this provider has no OAuth credential to send instead.
 */
export function redditRefusal(status: number, endpoint: string): string {
  const path = new URL(endpoint).pathname;
  const why =
    status === 403
      ? "Reddit blocks unauthenticated .json requests from this server's IP, and the reddit provider has no Reddit credential (OAuth app) or proxy route to use instead"
      : status === 429
        ? "Reddit rate-limited this server's IP"
        : "Reddit did not return a listing";
  return `reddit answered HTTP ${status} for ${path}: ${why}`;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export const redditProvider: PlatformProvider = {
  id: "reddit",
  capabilities: ["posts", "search", "comments", "profile"],
  // Reddit's public pages and `.json` endpoints need no auth, so the normal
  // waterfall works — and covers the 404/429/5xx cases this provider nulls on.
  shortCircuits: false,

  matches(url) {
    const h = hostOf(url);
    return h === "reddit.com" || (h?.endsWith(".reddit.com") ?? false);
  },

  async fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
    const limit = req.limit ?? 25;
    const f = ctx.fetch ?? egressFetch;
    let endpoint: string;

    // Profile: a user's account metadata (karma, cake day, subreddit blurb).
    if (req.capability === "profile") {
      const username =
        redditUser(req.url) ?? (typeof req.input?.username === "string" ? req.input.username : undefined);
      if (!username) return null;
      const about = `https://www.reddit.com/user/${encodeURIComponent(username)}/about.json`;
      const res = await f(about, {
        headers: { "user-agent": UA, accept: "application/json" },
      });
      if (!res.ok) {
        ctx.onUnavailable?.(redditRefusal(res.status, about));
        return null;
      }
      const records = mapUserAbout(await res.json());
      if (records.length === 0) return null;
      return { kind: "profile", records, costUsd: 0, engine: "native" };
    }

    if (req.capability === "search") {
      const q = typeof req.input?.q === "string" ? req.input.q : undefined;
      if (!q) return null;
      const encoded = encodeURIComponent(q).replace(/%20/g, "+");
      endpoint = `https://www.reddit.com/search.json?q=${encoded}&limit=${limit}`;
    } else {
      if (!req.url) return null;
      // Append `.json` to the PATH and keep any existing query (a sort/time param
      // like `/r/x/top/?t=week`). The old string-replace put `.json` mid-URL after
      // the query — `?t=week.json?limit=25` — which Reddit 404s, nulling a valid URL.
      let u: URL;
      try {
        u = new URL(req.url);
      } catch {
        return null;
      }
      u.pathname = `${u.pathname.replace(/\/+$/, "").replace(/\.json$/, "")}.json`;
      u.searchParams.set("limit", String(limit));
      endpoint = u.toString();
    }

    const res = await f(endpoint, {
      headers: { "user-agent": UA, accept: "application/json" },
    });
    if (!res.ok) {
      ctx.onUnavailable?.(redditRefusal(res.status, endpoint));
      return null;
    }

    const records = mapListing(await res.json(), req.capability);
    return { kind: req.capability, records, costUsd: 0, engine: "native" };
  },
};
