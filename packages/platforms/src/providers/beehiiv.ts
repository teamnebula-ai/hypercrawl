import { egressFetch } from "@hypercrawl/core/egress";
import type {
  PlatformProvider,
  PlatformRecord,
  PlatformResult,
  PlatformRequest,
  PlatformContext,
} from "../types.js";

/**
 * beehiiv — NATIVE, via the public RSS feed every publication exposes at
 * `<origin>/feed`. No auth, no credential, no metered call.
 *
 * Native is not merely the chosen option here: all three beehiiv actors on
 * Apify have fewer than five monthly users and zero ratings between them, so
 * there is no credible hosted alternative to delegate to.
 */

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&#39;": "'",
};

function decodeEntities(s: string): string {
  return s.replace(/&(?:amp|lt|gt|quot|apos|#39);/g, (m) => ENTITIES[m] ?? m);
}

/** Inner text of the first `<tag>` in a fragment, entity-decoded. */
function tag(fragment: string, name: string): string | undefined {
  const m = fragment.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i"));
  if (!m) return undefined;
  const raw = m[1]!.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1").trim();
  return raw.length > 0 ? decodeEntities(raw) : undefined;
}

/** Parse RSS 2.0 into records. Regex-based: feeds are machine-generated and flat. */
export function parseRssItems(xml: string): PlatformRecord[] {
  const items = xml.match(/<item[\s\S]*?<\/item>/gi) ?? [];
  return items.flatMap((frag) => {
    const link = tag(frag, "link");
    const guid = tag(frag, "guid");
    // An item with neither guid nor link has no stable id — drop it rather than
    // emit a non-conformant `id: ""` record (providers don't self-validate).
    const id = guid ?? link ?? "";
    if (id.length === 0) return [];
    const pubDate = tag(frag, "pubDate");
    const parsed = pubDate ? new Date(pubDate) : null;

    const fields: Record<string, unknown> = {};
    const title = tag(frag, "title");
    const description = tag(frag, "description");
    const author = tag(frag, "author") ?? tag(frag, "dc:creator");
    if (title !== undefined) fields.title = title;
    if (description !== undefined) fields.description = description;
    if (author !== undefined) fields.author = author;
    if (link !== undefined) fields.link = link;

    return [
      {
        id,
        url: link,
        fields,
        createdAt:
          parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : undefined,
      },
    ];
  });
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export const beehiivProvider: PlatformProvider = {
  id: "beehiiv",
  capabilities: ["posts"],
  // Publication pages and /feed are publicly fetchable, so the normal waterfall
  // handles them (and handles a non-listing path this provider cannot).
  shortCircuits: false,

  matches(url) {
    const h = hostOf(url);
    return h === "beehiiv.com" || (h?.endsWith(".beehiiv.com") ?? false);
  },

  async fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
    const target =
      req.url ??
      (typeof req.input?.publicationUrl === "string" ? req.input.publicationUrl : undefined);
    if (!target) return null;

    let origin: string;
    try {
      origin = new URL(target).origin;
    } catch {
      return null;
    }

    const f = ctx.fetch ?? egressFetch;
    const res = await f(`${origin}/feed`, { headers: { accept: "application/rss+xml" } });
    if (!res.ok) return null;

    const all = parseRssItems(await res.text());
    const records = req.limit ? all.slice(0, req.limit) : all;
    return { kind: "posts", records, costUsd: 0, engine: "native" };
  },
};
