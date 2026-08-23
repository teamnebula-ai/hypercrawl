import type {
  PlatformCapability,
  PlatformProvider,
  PlatformRecord,
  PlatformResult,
  PlatformRequest,
  PlatformContext,
} from "../types.js";

/**
 * LinkedIn — NATIVE (Path B), authenticated. LinkedIn walls anonymous browsers,
 * but a POOLED, LOGGED-IN account (the AccountPool) driving our own stealth
 * browser through a residential exit reaches the site's own Voyager API — the
 * same Path-B pattern as IG/X/FB. We capture the Voyager XHRs (`/voyager/api/`)
 * the page fires and map them; no signer, no third-party actor.
 *
 * Voyager's payload is deeply nested and volatile (a `data` object plus a flat
 * `included[]` of entities keyed by `entityUrn`), so the mappers WALK the tree
 * and collect entities structurally rather than following a fixed path. The
 * walkers are unit-tested against representative fixtures; live capture needs a
 * logged-in account and is smoke-only.
 */

/** LinkedIn URL shapes we route; anything else -> null (unroutable). */
export type LinkedinRoute =
  | { kind: "profile" }
  | { kind: "company" }
  | { kind: "company-posts" }
  | { kind: "profile-posts"; baseProfileUrl: string };

/**
 * Classify a LinkedIn URL by path shape. Returns null for paths we don't route
 * (search, feed updates, bare /posts/ permalinks, unknown).
 */
export function classifyLinkedin(url: string): LinkedinRoute | null {
  let path: string;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (!(host === "linkedin.com" || host.endsWith(".linkedin.com"))) return null;
    path = u.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
  // Profile activity/posts: /in/<slug>/recent-activity(/<tab>) or /in/<slug>/detail/recent-activity.
  // The trailing (?:\/|$) is a boundary anchor so a real sub-tab (/all, /shares,
  // /comments, /reactions) still routes here, but a hyphen-suffixed lookalike
  // (recent-activity-summary) does NOT over-match.
  const activity = path.match(/^\/in\/([^/]+)\/(?:detail\/)?recent-activity(?:\/|$)/);
  if (activity) {
    return { kind: "profile-posts", baseProfileUrl: `https://www.linkedin.com/in/${activity[1]}` };
  }
  // Company posts: /company/<slug>/posts
  if (/^\/company\/[^/]+\/posts$/.test(path)) return { kind: "company-posts" };
  // Company details: /company/<slug> (optionally trailing /about)
  if (/^\/company\/[^/]+(?:\/about)?$/.test(path)) return { kind: "company" };
  // Bare person profile: /in/<slug>
  if (/^\/in\/[^/]+$/.test(path)) return { kind: "profile" };
  return null;
}

/** The capability a classified route produces. */
function routeCapability(route: LinkedinRoute): PlatformCapability {
  switch (route.kind) {
    case "profile":
      return "profile";
    case "company":
      return "company";
    case "company-posts":
    case "profile-posts":
      return "posts";
  }
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Voyager tree-walking mappers.
// ---------------------------------------------------------------------------

/** Recursively collect objects matching `pred` across captured pages, deduped by key. */
function collectEntities(
  pages: unknown[],
  pred: (o: Record<string, unknown>) => boolean,
  keyOf: (o: Record<string, unknown>) => string,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  const visit = (v: unknown, depth: number) => {
    if (depth > 40 || v === null || typeof v !== "object") return;
    if (!Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (pred(o)) {
        const k = keyOf(o) || String(out.length);
        if (!seen.has(k)) {
          seen.add(k);
          out.push(o);
        }
      }
    }
    const children = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>);
    for (const c of children) visit(c, depth + 1);
  };
  for (const p of pages) visit(p, 0);
  return out;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
/** LinkedIn text is often `{ text: "..." }`; sometimes a bare string. */
function ldText(v: unknown): string | undefined {
  if (typeof v === "string") return v.length > 0 ? v : undefined;
  const t = (v as { text?: unknown } | null)?.text;
  return typeof t === "string" && t.length > 0 ? t : undefined;
}

/** Map the captured Voyager pages to a single profile record. */
export function mapVoyagerProfile(pages: unknown[]): PlatformRecord[] {
  const people = collectEntities(
    pages,
    (o) => typeof o.firstName === "string" && ("lastName" in o || "headline" in o || "publicIdentifier" in o),
    (o) => str(o.entityUrn) ?? str(o.publicIdentifier) ?? "",
  );
  const p = people[0];
  if (!p) return [];
  const publicId = str(p.publicIdentifier);
  const fields: Record<string, unknown> = {
    firstName: p.firstName,
    lastName: p.lastName,
    headline: ldText(p.headline),
    occupation: ldText(p.occupation),
    locationName: str(p.locationName) ?? ldText(p.geoLocation),
    publicIdentifier: publicId,
  };
  return [
    {
      id: str(p.entityUrn) ?? publicId ?? `${p.firstName as string}`,
      ...(publicId ? { url: `https://www.linkedin.com/in/${publicId}` } : {}),
      fields,
    },
  ];
}

/** Map the captured Voyager pages to a single company record. */
export function mapVoyagerCompany(pages: unknown[]): PlatformRecord[] {
  const companies = collectEntities(
    pages,
    (o) =>
      typeof o.name === "string" &&
      (typeof o.staffCount === "number" || "universalName" in o || String(o.$type ?? "").includes("Company")),
    (o) => str(o.entityUrn) ?? str(o.universalName) ?? "",
  );
  const c = companies[0];
  if (!c) return [];
  const universal = str(c.universalName);
  const fields: Record<string, unknown> = {
    name: c.name,
    universalName: universal,
    staffCount: num(c.staffCount),
    tagline: ldText(c.tagline),
    industry: ldText(c.industry),
    description: ldText(c.description),
  };
  return [
    {
      id: str(c.entityUrn) ?? universal ?? (c.name as string),
      ...(universal ? { url: `https://www.linkedin.com/company/${universal}` } : {}),
      fields,
    },
  ];
}

/** Map the captured Voyager pages to post records (feed updates / shares). */
export function mapVoyagerPosts(pages: unknown[], limit?: number): PlatformRecord[] {
  const updates = collectEntities(
    pages,
    (o) =>
      "commentary" in o ||
      String(o.$type ?? "").includes("UpdateV2") ||
      (typeof o.entityUrn === "string" && /:(activity|ugcPost|share):/.test(o.entityUrn as string)),
    (o) => str(o.entityUrn) ?? "",
  );
  const out: PlatformRecord[] = [];
  for (const u of updates) {
    const urn = str(u.entityUrn);
    const text = ldText((u.commentary as { text?: unknown } | undefined)?.text) ?? ldText(u.commentary);
    if (!urn && !text) continue;
    const social = (u.socialDetail ?? u) as { totalSocialActivityCounts?: Record<string, unknown> } & Record<string, unknown>;
    const counts = (social.totalSocialActivityCounts ?? social) as Record<string, unknown>;
    const actor = (u.actor as { name?: unknown } | undefined)?.name;
    const id = urn ?? `post-${out.length}`;
    // Keep the ACTUAL urn type — activity / ugcPost / share are different id
    // spaces, so splicing the number into `urn:li:activity:` would 404 a ugcPost.
    const updateUrn = urn?.match(/urn:li:(?:activity|ugcPost|share):\d+/)?.[0];
    out.push({
      id,
      ...(updateUrn ? { url: `https://www.linkedin.com/feed/update/${updateUrn}/` } : {}),
      fields: {
        text,
        actorName: ldText(actor),
        numLikes: num(counts.numLikes),
        numComments: num(counts.numComments),
      },
    });
    if (limit && out.length >= limit) break;
  }
  return out;
}

/**
 * Drive the pooled account's browser to the LinkedIn URL, capture the Voyager
 * XHRs, and map them. Returns null when no browser seam is wired (no account) or
 * nothing usable is captured.
 */
async function fetchNative(
  route: LinkedinRoute,
  url: string,
  req: PlatformRequest,
  ctx: PlatformContext,
): Promise<PlatformResult | null> {
  const marker = "/voyager/api/";
  let pages: unknown[] = [];
  if (ctx.browserCaptureAll) {
    pages = await ctx.browserCaptureAll(url, marker, 8);
  } else if (ctx.browserCapture) {
    const one = await ctx.browserCapture(url, marker);
    if (one) pages = [one];
  }
  if (pages.length === 0) return null;

  if (route.kind === "profile") {
    const records = mapVoyagerProfile(pages);
    if (records.length > 0) return { kind: "profile", records, costUsd: 0, engine: "native" };
  } else if (route.kind === "company") {
    const records = mapVoyagerCompany(pages);
    if (records.length > 0) return { kind: "company", records, costUsd: 0, engine: "native" };
  } else {
    const records = mapVoyagerPosts(pages, req.limit);
    if (records.length > 0) return { kind: "posts", records, costUsd: 0, engine: "native" };
  }
  return null;
}

export const linkedinProvider: PlatformProvider = {
  id: "linkedin",
  capabilities: ["profile", "company", "posts"],
  // LinkedIn's authwall defeats anonymous crawling, so cold-start at the
  // specialist rung (our own logged-in browser through the account pool).
  shortCircuits: true,

  matches(url) {
    const h = hostOf(url);
    return h === "linkedin.com" || (h?.endsWith(".linkedin.com") ?? false);
  },

  // The route classifier knows which capability a URL shape produces; hand it
  // over so the URL-addressed ladder asks for the right one.
  capabilityForUrl(url: string): PlatformCapability | null {
    const route = classifyLinkedin(url);
    return route ? routeCapability(route) : null;
  },

  async fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
    const url = req.url;
    if (!url) return null;
    const route = classifyLinkedin(url);
    if (!route) return null;
    // The URL's shape decides what this provider produces; when the caller's
    // capability disagrees the honest answer is INAPPLICABLE (null).
    if (routeCapability(route) !== req.capability) return null;

    return fetchNative(route, url, req, ctx);
  },
};
