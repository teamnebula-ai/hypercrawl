import type {
  PlatformCapability,
  PlatformProvider,
  PlatformRecord,
  PlatformResult,
  PlatformRequest,
  PlatformContext,
} from "../types.js";

// ---------------------------------------------------------------------------
// MOVED VERBATIM from core/specialists.ts (deleted on this branch) — do not
// reformat. These functions define the EXACT rendered HTML that downstream
// markdown consumers already depend on, so any reflow changes their output.
//   esc, LinkedinRoute, classifyLinkedin,
//   LinkedinProfileItem, profileToHtml,
//   LinkedinCompanyItem, companyToHtml,
//   LinkedinPostItem,    postsToHtml
// profileToHtml / companyToHtml / postsToHtml were module-private in
// specialists.ts. They are exported here for direct testing/reuse; as of this
// branch their only callers are inside this module.
// ---------------------------------------------------------------------------

function esc(s: unknown): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * `esc` for an ATTRIBUTE value. `esc` alone covers text content, where a quote is harmless;
 * inside `href="..."` an unescaped quote closes the attribute and everything after it becomes
 * markup. Ported from packages/core/src/specialists.ts, which this provider replaced.
 */
function escAttribute(s: unknown): string {
  return esc(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * A URL we are willing to put in an href, or null.
 *
 * Only http(s) survive. `javascript:` and `data:` URLs are executable in an anchor, and post
 * URLs reach us from the Apify actor response, so they are attacker-influenceable via post
 * content. Anything unparseable is dropped rather than guessed at. Also ported from the
 * specialist this provider replaced — see #122 / #126.
 */
function safeLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** LinkedIn URL shapes we route to a dedicated actor; anything else -> null (normal cascade). */
export type LinkedinRoute =
  | { kind: "profile" }
  | { kind: "company" }
  | { kind: "company-posts" }
  | { kind: "profile-posts"; baseProfileUrl: string };

/**
 * Classify a LinkedIn URL by path shape so the specialist can dispatch to the right
 * harvestapi actor. Returns null for paths we don't have a handler for (search, feed
 * updates, bare /posts/ permalinks, unknown) so the normal cascade runs unchanged.
 */
export function classifyLinkedin(url: string): LinkedinRoute | null {
  let path: string;
  try {
    path = new URL(url).pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
  // Profile activity/posts: /in/<slug>/recent-activity(/<tab>) or /in/<slug>/detail/recent-activity.
  // The trailing (?:\/|$) is a boundary anchor (mirroring the /company and bare
  // /in siblings' `$`) so a real sub-tab (/all, /shares, /comments, /reactions)
  // still routes here, but a hyphen-suffixed lookalike (recent-activity-summary)
  // does NOT over-match and falls through to the normal cascade.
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

interface LinkedinProfileItem {
  firstName?: string;
  lastName?: string;
  name?: string;
  headline?: string;
  about?: string;
  linkedinUrl?: string;
  followerCount?: number;
  location?: { linkedinText?: string; parsed?: { text?: string } };
  experience?: Array<{ position?: string; companyName?: string; duration?: string }>;
  education?: Array<{ degree?: string; schoolName?: string }>;
}

/**
 * Render a LinkedIn profile item as minimal semantic HTML so it flows through the
 * normal crawl pipeline (htmlToMarkdown / raw-html / data) identically to a browser
 * fetch — the caller never has to special-case specialist output.
 */
export function profileToHtml(p: LinkedinProfileItem, url: string): string {
  const name = [p.firstName, p.lastName].filter(Boolean).join(" ") || p.name || "LinkedIn profile";
  const parts: string[] = [`<h1>${esc(name)}</h1>`];
  if (p.headline) parts.push(`<p><strong>${esc(p.headline)}</strong></p>`);

  const loc = p.location?.linkedinText || p.location?.parsed?.text;
  const meta: string[] = [];
  if (loc) meta.push(`Location: ${esc(loc)}`);
  if (p.followerCount != null) meta.push(`Followers: ${esc(p.followerCount)}`);
  meta.push(`URL: ${esc(p.linkedinUrl || url)}`);
  parts.push(`<p>${meta.join(" · ")}</p>`);

  if (p.about) parts.push(`<h2>About</h2><p>${esc(p.about)}</p>`);

  const exp = Array.isArray(p.experience) ? p.experience.slice(0, 6) : [];
  if (exp.length) {
    const lis = exp
      .map((x) => {
        const txt = `${x.position ?? ""}${x.companyName ? ` at ${x.companyName}` : ""}${x.duration ? ` (${x.duration})` : ""}`.trim();
        return `<li>${esc(txt)}</li>`;
      })
      .join("");
    parts.push(`<h2>Experience</h2><ul>${lis}</ul>`);
  }

  const edu = Array.isArray(p.education) ? p.education.slice(0, 4) : [];
  if (edu.length) {
    const lis = edu
      .map((e) => `<li>${esc([e.degree, e.schoolName].filter(Boolean).join(", "))}</li>`)
      .join("");
    parts.push(`<h2>Education</h2><ul>${lis}</ul>`);
  }

  return `<!doctype html><html><head><title>${esc(name)}</title></head><body><article>${parts.join("")}</article></body></html>`;
}

interface LinkedinCompanyItem {
  name?: string;
  tagline?: string;
  description?: string;
  website?: string;
  employeeCount?: number;
  followerCount?: number;
  industries?: Array<{ name?: string }>;
  locations?: Array<{ parsed?: { text?: string }; headquarter?: boolean; text?: string }>;
  specialities?: string[];
  foundedOn?: { year?: number };
  linkedinUrl?: string;
}

/** Render a LinkedIn company item as minimal semantic HTML (mirrors profileToHtml). */
export function companyToHtml(c: LinkedinCompanyItem, url: string): string {
  const name = c.name || "LinkedIn company";
  const parts: string[] = [`<h1>${esc(name)}</h1>`];
  if (c.tagline) parts.push(`<p><strong>${esc(c.tagline)}</strong></p>`);

  const hq =
    c.locations?.[0]?.parsed?.text ||
    c.locations?.[0]?.text ||
    (c.locations?.[0]?.headquarter ? "Headquarters" : undefined);
  const meta: string[] = [];
  if (c.website) meta.push(`Website: ${esc(c.website)}`);
  if (c.employeeCount != null) meta.push(`Employees: ${esc(c.employeeCount)}`);
  if (c.followerCount != null) meta.push(`Followers: ${esc(c.followerCount)}`);
  if (c.foundedOn?.year != null) meta.push(`Founded: ${esc(c.foundedOn.year)}`);
  if (hq) meta.push(`HQ: ${esc(hq)}`);
  meta.push(`URL: ${esc(c.linkedinUrl || url)}`);
  parts.push(`<p>${meta.join(" · ")}</p>`);

  if (c.description) parts.push(`<h2>About</h2><p>${esc(c.description)}</p>`);

  const specs = Array.isArray(c.specialities) ? c.specialities.filter(Boolean) : [];
  if (specs.length) {
    const lis = specs.map((s) => `<li>${esc(s)}</li>`).join("");
    parts.push(`<h2>Specialties</h2><ul>${lis}</ul>`);
  }

  return `<!doctype html><html><head><title>${esc(name)}</title></head><body><article>${parts.join("")}</article></body></html>`;
}

interface LinkedinPostItem {
  text?: string;
  content?: string;
  commentary?: string;
  url?: string;
  postUrl?: string;
  linkedinUrl?: string;
  reactionsCount?: number;
  likesCount?: number;
  commentsCount?: number;
}

/** Render an array of LinkedIn post items as a semantic list (truncate bodies, add links/counts). */
export function postsToHtml(items: LinkedinPostItem[]): string {
  const lis = items
    .slice(0, 20)
    .map((post) => {
      const raw = post.text || post.content || post.commentary || "";
      const bodyText = raw.length > 300 ? `${raw.slice(0, 300)}…` : raw;
      const link = safeLink(post.url || post.postUrl || post.linkedinUrl);
      const reactions = post.reactionsCount ?? post.likesCount;
      const bits: string[] = [];
      if (bodyText) bits.push(esc(bodyText));
      if (link) bits.push(`<a href="${escAttribute(link)}">${esc(link)}</a>`);
      const counts: string[] = [];
      if (reactions != null) counts.push(`${esc(reactions)} reactions`);
      if (post.commentsCount != null) counts.push(`${esc(post.commentsCount)} comments`);
      if (counts.length) bits.push(counts.join(" · "));
      return `<li>${bits.join(" — ")}</li>`;
    })
    .join("");
  const parts = [`<h1>Posts</h1>`, `<ul>${lis}</ul>`];
  return `<!doctype html><html><head><title>Posts</title></head><body><article>${parts.join("")}</article></body></html>`;
}

// ---------------------------------------------------------------------------
// End verbatim block.
// ---------------------------------------------------------------------------

const LINKEDIN_PROFILE_ACTOR = "harvestapi~linkedin-profile-scraper";
const LINKEDIN_COMPANY_ACTOR = "harvestapi~linkedin-company";
const LINKEDIN_COMPANY_POSTS_ACTOR = "harvestapi~linkedin-company-posts";
const LINKEDIN_PROFILE_POSTS_ACTOR = "harvestapi~linkedin-profile-posts";

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

/**
 * POST to an Apify actor and return its dataset items.
 *
 * A non-OK response is INAPPLICABLE (null) — the actor had nothing for this
 * input, so the caller skips this rung and climbs. A transport error THROWS:
 * acquire() records a thrown rung as a skip, and the capability-memory recorder
 * ignores skips, so a network blip cannot demote a rung that normally works.
 * The old specialists.ts wrapped everything in try/catch and returned null,
 * which hid real breakage.
 */
async function runActor(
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

/** Every own key with a defined value — the structured payload. */
function toFields(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

/** The capability a classified route actually produces. */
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

function postRecord(post: LinkedinPostItem, i: number): PlatformRecord {
  const link = post.url || post.postUrl || post.linkedinUrl;
  return {
    id: link ?? `post-${i}`,
    url: link,
    fields: toFields(post as unknown as Record<string, unknown>),
  };
}

// ---------------------------------------------------------------------------
// NATIVE (Path B) — capture LinkedIn's own Voyager API through our OWN
// logged-in browser (the AccountPool session + a residential exit), then map it.
// LinkedIn walls anonymous browsers, but a POOLED, AUTHENTICATED account is a
// different proposition — the same Path-B pattern that makes IG/X/FB native.
// Voyager's payload is deeply nested and volatile (a `data` object plus a flat
// `included[]` of entities keyed by `entityUrn`), so the mappers WALK the tree
// and collect entities structurally rather than following a fixed path. Native
// is tried FIRST; the Apify actors above become the bridge fallback. These
// walkers are unit-tested against representative fixtures; live capture needs a
// logged-in account and is smoke-only.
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
    const activityId = urn?.match(/:(?:activity|ugcPost|share):(\d+)/)?.[1];
    out.push({
      id,
      ...(activityId ? { url: `https://www.linkedin.com/feed/update/urn:li:activity:${activityId}/` } : {}),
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
 * Native Path-B attempt: drive the pooled account's browser to the LinkedIn URL,
 * capture the Voyager XHRs, and map them. Returns null when no browser seam is
 * wired (no account) or nothing usable is captured — the caller then falls back
 * to the Apify bridge.
 */
async function tryNativeLinkedin(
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
  // LinkedIn's authwall defeats every self-hosted browser, so climbing the
  // waterfall on a linkedin.com URL only burns rungs that cannot succeed.
  shortCircuits: true,

  matches(url) {
    const h = hostOf(url);
    return h === "linkedin.com" || (h?.endsWith(".linkedin.com") ?? false);
  },

  // capabilities[0] ("profile") is only right for /in/<slug>. A URL-addressed
  // fetch that guessed it asked /company/<slug> and /recent-activity for
  // "profile", which fetch() correctly refused — and since this provider
  // shortCircuits, that refusal is a hard failure with no rung to climb to.
  // The route classifier already knows the answer, so hand it over.
  capabilityForUrl(url: string): PlatformCapability | null {
    const route = classifyLinkedin(url);
    return route ? routeCapability(route) : null;
  },

  async fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
    const url = req.url;
    if (!url) return null;
    const route = classifyLinkedin(url);
    if (!route) return null;

    // The URL's shape decides what this provider can produce; the caller asked
    // for a specific capability. When they disagree the honest answer is
    // INAPPLICABLE (null) — the ladder skips and climbs, and the tool reports
    // "no result" — instead of returning, say, a profile labelled "posts".
    // No cross-route fetching: a bare /in/<slug> has no post source to read.
    if (routeCapability(route) !== req.capability) return null;

    // NATIVE FIRST: our own logged-in browser (AccountPool) capturing Voyager.
    const native = await tryNativeLinkedin(route, url, req, ctx);
    if (native) return native;

    // BRIDGE FALLBACK: the Apify harvestapi actors (inert without a token).
    if (!ctx.apifyToken) return null;

    switch (route.kind) {
      case "profile": {
        const items = await runActor(
          LINKEDIN_PROFILE_ACTOR,
          { profileScraperMode: "Profile details no email ($4 per 1k)", queries: [url] },
          ctx.apifyToken,
          ctx.fetch,
        );
        const p = items?.[0] as LinkedinProfileItem | undefined;
        if (!p) return null;
        return {
          kind: "profile",
          records: [
            {
              id: p.linkedinUrl || url,
              url: p.linkedinUrl || url,
              fields: toFields(p as unknown as Record<string, unknown>),
            },
          ],
          html: profileToHtml(p, url),
          costUsd: 0.004,
          engine: `apify:${LINKEDIN_PROFILE_ACTOR}`,
        };
      }
      case "company": {
        const items = await runActor(
          LINKEDIN_COMPANY_ACTOR,
          { companies: [url] },
          ctx.apifyToken,
          ctx.fetch,
        );
        const c = items?.[0] as LinkedinCompanyItem | undefined;
        if (!c) return null;
        return {
          kind: "company",
          records: [
            {
              id: c.linkedinUrl || url,
              url: c.linkedinUrl || url,
              fields: toFields(c as unknown as Record<string, unknown>),
            },
          ],
          html: companyToHtml(c, url),
          costUsd: 0.004,
          engine: `apify:${LINKEDIN_COMPANY_ACTOR}`,
        };
      }
      case "company-posts":
      case "profile-posts": {
        const actor =
          route.kind === "company-posts"
            ? LINKEDIN_COMPANY_POSTS_ACTOR
            : LINKEDIN_PROFILE_POSTS_ACTOR;
        const targets = route.kind === "company-posts" ? [url] : [route.baseProfileUrl];
        const items = (await runActor(
          actor,
          { targetUrls: targets, maxPosts: req.limit ?? 20 },
          ctx.apifyToken,
          ctx.fetch,
        )) as LinkedinPostItem[] | null;
        if (!items || items.length === 0) return null;
        return {
          kind: "posts",
          records: items.map(postRecord),
          html: postsToHtml(items),
          costUsd: 0.004 * items.length,
          engine: `apify:${actor}`,
        };
      }
    }
  },
};
