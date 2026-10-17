import { isLinkedInDomain } from "@hypercrawl/core";

/**
 * LinkedIn has no cookie to report: its login lives in a browser profile, and
 * the sign-in steps are for people who have not saved one yet. The read is the
 * check that reflects the profile's real state, so point there.
 */
const LINKEDIN_COOKIE_CHECK =
  "LinkedIn has no cookie check: its login lives in a browser profile, not in saved cookies. " +
  "To check it, run hypercrawl_linkedin_read on a linkedin.com profile or post URL. It reads through your connected " +
  "Chrome or the server's LinkedIn profile (after Save LinkedIn login) and fails with a sign-in message if LinkedIn has signed the session out.";

interface CookieSources {
  getCookies?: (domain: string) => Promise<unknown[]>;
  authLoad?: (domain: string) => Promise<{ cookies?: unknown[] } | null>;
}

/** Inspect available authentication without returning cookie values to the caller. */
export async function cookieAccess(domain: string, sources: CookieSources): Promise<{
  source: "collector" | "stored";
  cookieCount: number;
}> {
  if (isLinkedInDomain(domain)) throw new Error(LINKEDIN_COOKIE_CHECK);
  if (sources.getCookies) {
    try {
      const cookies = await sources.getCookies(domain);
      if (cookies.length) return { source: "collector", cookieCount: cookies.length };
    } catch (error) {
      // Missing browser connectivity is recoverable. Consent/permission errors
      // and other Collector failures must not be hidden by an older session.
      if (!(error instanceof Error) || !/^bridge_unavailable\b/.test(error.message)) throw error;
    }
  }
  const state = await sources.authLoad?.(domain);
  if (state?.cookies?.length) return { source: "stored", cookieCount: state.cookies.length };
  throw new Error(`No cookies available for ${domain}. Save this site's login with the Collector, then use hypercrawl_auth_list to verify the stored session.`);
}
