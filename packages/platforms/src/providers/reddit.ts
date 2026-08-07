import type {
  PlatformCapability,
  PlatformProvider,
  PlatformRecord,
  PlatformResult,
  PlatformRequest,
  PlatformContext,
} from "../types.js";

/**
 * Reddit — NATIVE, via the public JSON representation available on every
 * listing URL (append `.json`). No auth, no browser, no metered call.
 *
 * The simplest of the seven providers, which is why it ships early: it proves
 * the contract end to end on BOTH entry points — URL-addressed and
 * directly-addressed (search, which has no URL to match on) — at no risk.
 */

const UA = "hypercrawl/0.0 (+https://teamnebula.ai)";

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
      if (v !== undefined && v !== null) fields[k] = v;
    }

    out.push({
      id,
      url: permalink ? `https://www.reddit.com${permalink}` : undefined,
      fields,
      createdAt:
        typeof createdUtc === "number" ? new Date(createdUtc * 1000).toISOString() : undefined,
    });
  }
  return out;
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
  capabilities: ["posts", "search", "comments"],
  // Reddit's public pages and `.json` endpoints need no auth, so the normal
  // waterfall works — and covers the 404/429/5xx cases this provider nulls on.
  shortCircuits: false,

  matches(url) {
    const h = hostOf(url);
    return h === "reddit.com" || (h?.endsWith(".reddit.com") ?? false);
  },

  async fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
    const limit = req.limit ?? 25;
    let endpoint: string;

    if (req.capability === "search") {
      const q = typeof req.input?.q === "string" ? req.input.q : undefined;
      if (!q) return null;
      const encoded = encodeURIComponent(q).replace(/%20/g, "+");
      endpoint = `https://www.reddit.com/search.json?q=${encoded}&limit=${limit}`;
    } else {
      if (!req.url) return null;
      const stripped = req.url.replace(/\/$/, "").replace(/\.json$/, "");
      endpoint = `${stripped}.json?limit=${limit}`;
    }

    const f = ctx.fetch ?? fetch;
    const res = await f(endpoint, {
      headers: { "user-agent": UA, accept: "application/json" },
    });
    if (!res.ok) return null;

    const records = mapListing(await res.json(), req.capability);
    return { kind: req.capability, records, costUsd: 0, engine: "native" };
  },
};
