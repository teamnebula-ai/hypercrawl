/**
 * Hosts that must keep using the residential exit. A public/direct or
 * managed-unblocker fallback is not a substitute for Instagram, X, Reddit, or
 * LinkedIn — those either need a sticky residential IP or their own signed-in
 * path. Everything else may route around a metered-proxy outage.
 */
const RESIDENTIAL_REQUIRED_SUFFIXES = [
  "instagram.com",
  "x.com",
  "twitter.com",
  "reddit.com",
  "linkedin.com",
] as const;

/**
 * Is this proxy a metered (pay-per-GB) exit? Operators list the hosts or IPs of
 * their metered provider in `HYPERCRAWL_METERED_PROXY_HOSTS` (comma-separated).
 * A host may be given exactly or as a parent domain (`example-proxy.com` also
 * matches `geo.example-proxy.com`). Unlisted proxies are treated as unmetered.
 */
export function isMeteredProxy(
  proxy: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!proxy) return false;
  try {
    const host = new URL(proxy.includes("://") ? proxy : `http://${proxy}`).hostname
      .replace(/\.$/, "")
      .toLowerCase();
    const listed = (env.HYPERCRAWL_METERED_PROXY_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase().replace(/\.$/, ""))
      .filter(Boolean);
    return listed.some((entry) => host === entry || host.endsWith(`.${entry}`));
  } catch {
    return false;
  }
}

/** True when this URL must not silently fall back off the residential exit. */
export function requiresResidentialProxy(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    return RESIDENTIAL_REQUIRED_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

/**
 * May this request leave the metered proxy and continue on direct / unblocker paths?
 * Explicit pinned exits (account / native captures) never route around — the
 * caller asked for that door. Social hosts listed in {@link requiresResidentialProxy}
 * also stay on the residential exit and fail clearly when it is unavailable.
 */
export function mayRouteAroundMeteredProxy(opts: {
  url?: string;
  /** Caller passed a concrete proxy URL (not the env default, not `""`). */
  explicitProxy?: string;
}): boolean {
  if (opts.explicitProxy?.trim()) return false;
  if (opts.url && requiresResidentialProxy(opts.url)) return false;
  return true;
}
