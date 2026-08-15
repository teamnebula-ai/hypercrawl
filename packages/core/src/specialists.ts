/**
 * Tier-3 per-domain specialists — the deepest escalation.
 *
 * Some sites wall EVERY self-hosted browser no matter the IP, stealth, or session,
 * because beating them is a dedicated, continuously-maintained anti-detection
 * operation (rotating residential/mobile IP pools + reverse-engineered internal APIs
 * + per-request fingerprint rotation). LinkedIn is the canonical example: a direct
 * crawl hits the authwall every time. Rather than rebuild that arms race inside
 * HyperCrawl, we DELEGATE those domains to a provider that already runs it (Apify's
 * harvestapi LinkedIn actors).
 *
 * A matching specialist SHORT-CIRCUITS the browser for its domain — there's no point
 * spending a doomed browser+proxy attempt first. With no provider token the specialist
 * is INERT (returns null) and the normal cascade proceeds (and walls, exactly as
 * before), so nothing regresses.
 */

export interface SpecialistContext {
  /** Apify token (HYPERCRAWL_APIFY_TOKEN || APIFY_TOKEN). Absent -> specialist inert. */
  apifyToken?: string;
  /** Injected fetch (tests). */
  fetch?: typeof fetch;
}

export interface Specialist {
  name: string;
  /** Does this specialist handle the given URL's domain? */
  matches(url: string): boolean;
  /** Fetch the URL via the specialist provider. HTML on success, null if unavailable. */
  fetch(url: string, ctx: SpecialistContext): Promise<string | null>;
}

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

/** LinkedIn URL shapes we route to a dedicated actor; anything else -> null (normal cascade). */
type LinkedinRoute =
  | { kind: "profile" }
  | { kind: "company" }
  | { kind: "company-posts" }
  | { kind: "profile-posts"; baseProfileUrl: string };

/**
 * Classify a LinkedIn URL by path shape so the specialist can dispatch to the right
 * harvestapi actor. Returns null for paths we don't have a handler for (search, feed
 * updates, bare /posts/ permalinks, unknown) so the normal cascade runs unchanged.
 */
function classifyLinkedin(url: string): LinkedinRoute | null {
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

/** LinkedIn -> Apify harvestapi actors. Dispatches by URL shape (profile/company/posts). */
const linkedinSpecialist: Specialist = {
  name: "linkedin-apify",
  matches(url) {
    const h = hostOf(url);
    return h === "linkedin.com" || (h?.endsWith(".linkedin.com") ?? false);
  },
  async fetch(url, ctx) {
    if (!ctx.apifyToken) return null;
    const route = classifyLinkedin(url);
    if (!route) return null;
    try {
      switch (route.kind) {
        case "profile":
          return await linkedinProfileHtml(url, ctx.apifyToken, ctx.fetch);
        case "company":
          return await linkedinCompanyHtml(url, ctx.apifyToken, ctx.fetch);
        case "company-posts":
          return await linkedinPostsHtml(
            LINKEDIN_COMPANY_POSTS_ACTOR,
            { targetUrls: [url], maxPosts: 20 },
            ctx.apifyToken,
            ctx.fetch,
          );
        case "profile-posts":
          return await linkedinPostsHtml(
            LINKEDIN_PROFILE_POSTS_ACTOR,
            { targetUrls: [route.baseProfileUrl], maxPosts: 20 },
            ctx.apifyToken,
            ctx.fetch,
          );
      }
    } catch {
      return null;
    }
  },
};

export const SPECIALISTS: Specialist[] = [linkedinSpecialist];

/** The specialist that handles this URL's domain, or null if none does. */
export function resolveSpecialist(url: string): Specialist | null {
  return SPECIALISTS.find((s) => s.matches(url)) ?? null;
}

/**
 * Fetch a URL via its domain specialist when one matches AND is configured. Returns
 * HTML, or null when no specialist handles the domain or the provider is unavailable.
 */
export async function specialistFetch(url: string, ctx: SpecialistContext): Promise<string | null> {
  const sp = resolveSpecialist(url);
  if (!sp) return null;
  return sp.fetch(url, ctx);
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

/** Run the Apify LinkedIn profile actor for one URL and render it as semantic HTML. */
async function linkedinProfileHtml(
  url: string,
  token: string,
  fetchImpl?: typeof fetch,
): Promise<string | null> {
  const f = fetchImpl ?? fetch;
  const endpoint = `https://api.apify.com/v2/acts/${LINKEDIN_PROFILE_ACTOR}/run-sync-get-dataset-items?token=${encodeURIComponent(token)}`;
  const res = await f(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      profileScraperMode: "Profile details no email ($4 per 1k)",
      queries: [url],
    }),
  });
  if (!res.ok) return null;
  const items = (await res.json()) as LinkedinProfileItem[];
  const p = Array.isArray(items) ? items[0] : null;
  if (!p) return null;
  return profileToHtml(p, url);
}

function esc(s: unknown): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function safeLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

function escAttribute(s: string): string {
  return esc(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * Render a LinkedIn profile item as minimal semantic HTML so it flows through the
 * normal crawl pipeline (htmlToMarkdown / raw-html / data) identically to a browser
 * fetch — the caller never has to special-case specialist output.
 */
function profileToHtml(p: LinkedinProfileItem, url: string): string {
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

/** Run the Apify LinkedIn company actor for one URL and render it as semantic HTML. */
async function linkedinCompanyHtml(
  url: string,
  token: string,
  fetchImpl?: typeof fetch,
): Promise<string | null> {
  const f = fetchImpl ?? fetch;
  const endpoint = `https://api.apify.com/v2/acts/${LINKEDIN_COMPANY_ACTOR}/run-sync-get-dataset-items?token=${encodeURIComponent(token)}`;
  const res = await f(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ companies: [url] }),
  });
  if (!res.ok) return null;
  const items = (await res.json()) as LinkedinCompanyItem[];
  const c = Array.isArray(items) ? items[0] : null;
  if (!c) return null;
  return companyToHtml(c, url);
}

/** Render a LinkedIn company item as minimal semantic HTML (mirrors profileToHtml). */
function companyToHtml(c: LinkedinCompanyItem, url: string): string {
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

/**
 * Run a harvestapi posts actor (company-posts or profile-posts) and render the result
 * as a semantic list. Fields vary across actors, so every field is read defensively.
 */
async function linkedinPostsHtml(
  actor: string,
  body: { targetUrls: string[]; maxPosts: number },
  token: string,
  fetchImpl?: typeof fetch,
): Promise<string | null> {
  const f = fetchImpl ?? fetch;
  const endpoint = `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?token=${encodeURIComponent(token)}`;
  const res = await f(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) return null;
  const items = (await res.json()) as LinkedinPostItem[];
  if (!Array.isArray(items) || items.length === 0) return null;
  return postsToHtml(items);
}

/** Render an array of LinkedIn post items as a semantic list (truncate bodies, add links/counts). */
function postsToHtml(items: LinkedinPostItem[]): string {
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
