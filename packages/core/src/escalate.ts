/**
 * Block-triggered residential escalation.
 *
 * Most front ends load fine from a direct (datacenter) IP, so routing everything
 * through pay-per-GB residential is wasteful. Instead: fetch direct first, detect a
 * block, and ONLY THEN retry once through a residential proxy. This keeps residential
 * bandwidth spent on the hard tail (IP-reputation blocks) while the common case stays
 * free and fast.
 *
 * The residential proxy is just an HTTP-proxy URL (vendor-agnostic) — e.g. Apify
 * residential `http://groups-RESIDENTIAL,country-US:<pw>@proxy.apify.com:8000`, set via
 * the `residentialProxy` option or the `HYPERCRAWL_RESIDENTIAL_PROXY` env. Note: a
 * residential IP defeats IP-reputation blocks, but NOT deep anti-bot (TLS/behavioral/
 * JS-challenge) sites like IMDb — those need a managed unblocker, a separate concern.
 */

/** Anti-bot challenge phrases/markers seen in block/interstitial pages (lowercased). */
const BLOCK_MARKERS = [
  "just a moment", // Cloudflare
  "enable javascript and cookies", // Cloudflare
  "checking your browser", // Cloudflare (legacy)
  "/cdn-cgi/challenge-platform", // Cloudflare challenge
  "pardon our interruption", // PerimeterX / HUMAN
  "px-captcha", // PerimeterX
  "access denied", // Akamai
  "you don't have permission to access", // Akamai
  "request unsuccessful. incapsula", // Imperva/Incapsula
  "datadome", // DataDome
  "gokuprops", // AWS WAF challenge SDK
  "awswafcookie", // AWS WAF challenge
  "captcha",
  "are you a human",
  "enable js and cookies",
  "enable javascript to continue",
];

/**
 * Heuristic: does this response look like an anti-bot block rather than real content?
 * True when the status is a blocking code (403/429/503), the body carries a known
 * challenge marker, or the body is a tiny contentless stub (no heading and no embedded
 * structured data — the shape of a challenge page like IMDb's ~2KB stub).
 */
export function looksBlocked(html: string, status?: number): boolean {
  if (status === 403 || status === 429 || status === 503) return true;

  const lower = html.toLowerCase();
  for (const m of BLOCK_MARKERS) {
    if (lower.includes(m)) return true;
  }

  // Tiny + contentless: short body with no real content signal. Pages that carry an
  // <h1>, an <article>, or embedded data (__NEXT_DATA__ / JSON-LD / hydration state)
  // are real even when small, so they are spared.
  if (html.length < 2500) {
    const hasContent =
      lower.includes("<h1") ||
      lower.includes("<article") ||
      lower.includes("__next_data__") ||
      lower.includes("application/ld+json") ||
      lower.includes("__nuxt__") ||
      lower.includes("__apollo_state__");
    if (!hasContent) return true;
  }
  return false;
}

export interface EscalateDeps {
  /** Fetch rendered HTML, optionally through the given proxy URL. */
  fetchHtml: (url: string, proxy?: string) => Promise<string>;
  /** Residential proxy URL to escalate to. Defaults to HYPERCRAWL_RESIDENTIAL_PROXY env. */
  residentialProxy?: string;
  /** Environment lookup (injectable for tests). */
  env?: NodeJS.ProcessEnv;
}

export interface EscalateResult {
  html: string;
  /** Whether the residential retry was used. */
  escalated: boolean;
  /** Whether the final result still looks blocked. */
  blocked: boolean;
}

/**
 * Fetch a URL with block-triggered residential escalation: direct first; if the result
 * looks blocked AND a residential proxy is configured, retry ONCE through it. Never makes
 * a third attempt (a residential retry that is still blocked is reported as blocked:true).
 */
export async function fetchWithEscalation(url: string, deps: EscalateDeps): Promise<EscalateResult> {
  const direct = await deps.fetchHtml(url, undefined);
  if (!looksBlocked(direct)) return { html: direct, escalated: false, blocked: false };

  const proxy = deps.residentialProxy ?? (deps.env ?? process.env).HYPERCRAWL_RESIDENTIAL_PROXY;
  if (!proxy) return { html: direct, escalated: false, blocked: true };

  const viaResidential = await deps.fetchHtml(url, proxy);
  return { html: viaResidential, escalated: true, blocked: looksBlocked(viaResidential) };
}
