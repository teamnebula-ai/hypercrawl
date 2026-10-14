import { isLinkedInDomain, LINKEDIN_PROFILE_REQUIRED } from "@hypercrawl/core";

interface CookieSources {
  getCookies?: (domain: string) => Promise<unknown[]>;
  authLoad?: (domain: string) => Promise<{ cookies?: unknown[] } | null>;
}

/** Inspect available authentication without returning cookie values to the caller. */
export async function cookieAccess(domain: string, sources: CookieSources): Promise<{
  source: "collector" | "stored";
  cookieCount: number;
}> {
  if (isLinkedInDomain(domain)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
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
