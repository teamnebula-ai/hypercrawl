/**
 * Which stored-session keys a host should be allowed to match, in order.
 *
 * Sessions are saved per domain and were looked up with an exact string match,
 * which quietly loses the common case. A login captured for `linkedin.com` did
 * not serve a crawl of `www.linkedin.com`: `getSession` returned null, the
 * context opened unauthenticated, and the run came back with an authwall URL.
 * Nothing errored, so it read as an expired login rather than a lookup miss —
 * the worst shape a bug can take, because the obvious next move (re-capture
 * the session) does not fix it.
 *
 * So a host tries itself first, then each parent, stopping before the
 * registrable domain would be shorter than two labels. Exact-first matters:
 * a session deliberately saved for `m.facebook.com` must beat the one saved
 * for `facebook.com`, never the other way round.
 *
 * This deliberately does not consult the public suffix list. The only thing it
 * can get wrong is offering `co.uk` as a candidate for `bbc.co.uk`, and since
 * nobody captures a login under a public suffix that candidate simply misses.
 * A PSL dependency to prevent a guaranteed-null lookup is not worth it.
 */

/** Lowercased host with any port and trailing dot removed. */
export function normalizeHost(host: string): string {
  return (host || "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/:\d+$/, "");
}

/**
 * Canonical domain for *writing* session rows / Secret Manager ids.
 * Strips a leading `www.` only when another label remains afterward
 * (`www.example.com` → `example.com`; leaves `www.com` alone).
 */
export function canonicalSessionDomain(host: string): string {
  const normalized = normalizeHost(host);
  if (!normalized) return "";
  if (/^www\.[^.]+\./i.test(normalized)) return normalized.replace(/^www\./i, "");
  return normalized;
}

/**
 * `www.linkedin.com` → `["www.linkedin.com", "linkedin.com"]`.
 * `linkedin.com` → `["linkedin.com", "www.linkedin.com"]` (apex then legacy www twin).
 * An IP address or single label returns just itself.
 */
export function sessionDomainCandidates(host: string): string[] {
  const normalized = normalizeHost(host);
  if (!normalized) return [];

  // An IPv4 literal has no parent worth trying, and walking its octets would
  // offer nonsense like "0.1" as a domain.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(normalized)) return [normalized];

  const labels = normalized.split(".").filter(Boolean);
  if (labels.length < 2) return [normalized];

  const out: string[] = [];
  for (let i = 0; i <= labels.length - 2; i += 1) {
    out.push(labels.slice(i).join("."));
  }
  // Apex lookups must still find a session saved under www.* before canonical
  // writes landed. Prefer exact/parents first so a deliberate apex row wins.
  if (!normalized.startsWith("www.") && labels.length >= 2) {
    const wwwTwin = `www.${normalized}`;
    if (!out.includes(wwwTwin)) out.push(wwwTwin);
  }
  return out;
}
