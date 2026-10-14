/** LinkedIn sessions stay in the browser profile where the user signed in. */
export const LINKEDIN_PROFILE_REQUIRED =
  "LinkedIn requires a signed-in browser profile, never copied cookies. Either use your current Chrome profile: " +
  "enable LinkedIn page access in HyperCrawl Collector and keep Chrome signed in at linkedin.com; " +
  "or sign the hosted server in as its own device: run hypercrawl_auth_login_start with platform linkedin " +
  "and finish the login at the liveUrl. Then use hypercrawl_linkedin_read. " +
  "Saved LinkedIn cookies and separate browser sessions are disabled to protect your login.";

export function isLinkedInDomain(value: string): boolean {
  const host = value.trim().toLowerCase().replace(/^\.+/, "").replace(/\.$/, "");
  return host === "linkedin.com" || host.endsWith(".linkedin.com");
}

export function isLinkedInUrl(value: string): boolean {
  try { return isLinkedInDomain(new URL(value).hostname); } catch { return false; }
}

/** Reject imported state even if the requested starting URL belongs to another site. */
export function assertNoLinkedInStorageState(state: unknown): void {
  // Playwright also accepts a filename. This structural API accepts inline state
  // only, otherwise a file could hide LinkedIn cookies from the preflight guard.
  if (typeof state === "string") throw new Error("Browser storageState must be an inline object; session files cannot be inspected safely before launch.");
  if (!state || typeof state !== "object") return;
  const s = state as { cookies?: unknown; origins?: unknown };
  const cookies = Array.isArray(s.cookies) ? s.cookies : [];
  const origins = Array.isArray(s.origins) ? s.origins : [];
  if (cookies.some((c) => c && typeof c === "object" && (
    (typeof c.domain === "string" && isLinkedInDomain(c.domain)) ||
    (typeof c.url === "string" && isLinkedInUrl(c.url))
  )) || origins.some((o) => o && typeof o === "object" &&
    typeof o.origin === "string" && isLinkedInUrl(o.origin))) {
    throw new Error(LINKEDIN_PROFILE_REQUIRED);
  }
}
