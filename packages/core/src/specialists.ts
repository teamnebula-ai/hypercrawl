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

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

/** LinkedIn -> Apify harvestapi profile scraper. Handles person profile URLs (/in/<slug>). */
const linkedinSpecialist: Specialist = {
  name: "linkedin-apify",
  matches(url) {
    const h = hostOf(url);
    return h === "linkedin.com" || (h?.endsWith(".linkedin.com") ?? false);
  },
  async fetch(url, ctx) {
    if (!ctx.apifyToken) return null;
    // Only person-profile URLs are scrapeable by the profile actor; other LinkedIn
    // paths (company, posts, search) fall through to the normal cascade for now.
    if (!/\/in\//.test(url)) return null;
    try {
      return await linkedinProfileHtml(url, ctx.apifyToken, ctx.fetch);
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
