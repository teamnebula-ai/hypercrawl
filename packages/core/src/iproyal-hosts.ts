/**
 * Hosts that must keep using the metered residential exit. A public/direct or
 * managed-unblocker fallback is not a substitute for Instagram, X, Reddit, or
 * LinkedIn — those either need the sticky residential IP or their own signed-in
 * path. Everything else may route around an IPRoyal outage.
 */
const IPROYAL_REQUIRED_SUFFIXES = [
  "instagram.com",
  "x.com",
  "twitter.com",
  "reddit.com",
  "linkedin.com",
] as const;

/**
 * Is this proxy an IPRoyal exit? `*.iproyal.com` always is. IPRoyal ISP and
 * static exits are often handed out as a bare IP, which no hostname rule can
 * recognise; list those in `HYPERCRAWL_IPROYAL_HOSTS` (comma-separated hosts or
 * IPs) so the pause and reserve checks apply to them too.
 */
export function isIpRoyalProxy(
  proxy: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!proxy) return false;
  try {
    const host = new URL(proxy.includes("://") ? proxy : `http://${proxy}`).hostname
      .replace(/\.$/, "")
      .toLowerCase();
    if (host === "iproyal.com" || host.endsWith(".iproyal.com")) return true;
    const listed = (env.HYPERCRAWL_IPROYAL_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase().replace(/\.$/, ""))
      .filter(Boolean);
    return listed.includes(host);
  } catch {
    return false;
  }
}

/** True when this URL must not silently fall back off IPRoyal. */
export function requiresIpRoyalProxy(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    return IPROYAL_REQUIRED_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

/**
 * May this request leave IPRoyal and continue on direct / unblocker paths?
 * Explicit pinned exits (account / native captures) never route around — the
 * caller asked for that door. Social hosts listed in {@link requiresIpRoyalProxy}
 * also stay on IPRoyal and fail clearly when it is unavailable.
 */
export function mayRouteAroundIpRoyal(opts: {
  url?: string;
  /** Caller passed a concrete proxy URL (not the env default, not `""`). */
  explicitProxy?: string;
}): boolean {
  if (opts.explicitProxy?.trim()) return false;
  if (opts.url && requiresIpRoyalProxy(opts.url)) return false;
  return true;
}
