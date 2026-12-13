/**
 * Signed-in crawls through the login's persistent server browser profile.
 *
 * Today's crawl injects a saved login's cookies into a fresh browser context,
 * which is how sites spot a copied session. When the (tenant, domain, account)
 * login has a profile on disk (site-profiles.ts), the crawl opens that profile
 * instead, with its sticky exit and stored user agent. A login saved before
 * profiles existed is converted lazily: the first crawl seeds a profile from
 * it (with the same site-root check a Save uses) and uses it from then on.
 */

import type { Cookie } from "@hypercrawl/bridge";
import { normalizeHost } from "@hypercrawl/registry";
import { ProfileSeedError, type ProfileKey, type SiteProfiles } from "./site-profiles.js";
import { looksLikeLoginPage, profileAccount, siteRootVerify, type StoredOrigin } from "./site-seed.js";

/** One saved login, as the sessions table holds it. */
export interface CrawlCandidate {
  domain: string;
  account: string;
  state: { cookies: unknown[]; origins: unknown[] };
}

export type ProfileCrawlResult = { kind: "none" } | { kind: "failed"; message: string } | { kind: "page"; html: string; finalUrl: string };

export interface ProfileCrawler {
  /** Fetch `url` through the login's profile; "none" means fall back to cookie injection. */
  fetch(url: string, candidate: CrawlCandidate, opts?: { waitUntil?: "load" | "domcontentloaded" | "networkidle" }): Promise<ProfileCrawlResult>;
}

interface CrawlPage {
  goto(url: string, opts: { waitUntil: string; timeout: number }): Promise<unknown>;
  url(): string;
  content(): Promise<string>;
}

export function buildProfileCrawler(
  profiles: Pick<SiteProfiles, "status" | "open" | "seed" | "markFailed" | "failedMessage">,
  deps: {
    tenantId: () => string;
    /** Mark the sessions row for (domain, account) as profile-seeded. */
    markProfile: (domain: string, account: string) => Promise<unknown>;
    /** How long a crawl queues behind another user of the same profile before failing. */
    waitMs?: number;
    navTimeoutMs?: number;
    onError?: (msg: string) => void;
  },
): ProfileCrawler {
  const log = deps.onError ?? ((msg: string) => console.error(msg));
  // A pool login the site rejected is not seeded again by this process.
  const conversionTried = new Set<string>();

  async function convert(key: ProfileKey, candidate: CrawlCandidate): Promise<boolean> {
    const id = JSON.stringify(key);
    if (conversionTried.has(id)) return false;
    conversionTried.add(id);
    const origins = (candidate.state.origins as StoredOrigin[]).filter((o) => o && typeof o.origin === "string" && Array.isArray(o.localStorage));
    try {
      await profiles.seed(key, {
        cookies: candidate.state.cookies as Cookie[],
        ...(origins.length ? { localStorage: origins } : {}),
        verify: siteRootVerify(key.domain, deps.navTimeoutMs),
      }, deps.navTimeoutMs ? { navTimeoutMs: deps.navTimeoutMs } : {});
    } catch (err) {
      if (!(err instanceof ProfileSeedError)) throw err;
      log(`hypercrawl: could not move the saved ${key.domain} login into a server profile (${err.message}); using its cookies`);
      return false;
    }
    await deps.markProfile(candidate.domain, candidate.account);
    return true;
  }

  return {
    async fetch(url, candidate, opts = {}) {
      const key: ProfileKey = { tenantId: deps.tenantId(), domain: normalizeHost(candidate.domain), account: profileAccount(candidate.account) };
      const status = await profiles.status(key);
      if (status === "failed") return { kind: "failed", message: profiles.failedMessage(key) };
      if (status === "none" && !(await convert(key, candidate))) return { kind: "none" };
      // Bounded queue behind other users of this profile; ProfileBusyError after that.
      const opened = await profiles.open(key, { mode: "read", headless: true, wait: true, waitMs: deps.waitMs ?? 60_000 });
      try {
        const page = opened.browser.page as unknown as CrawlPage;
        // "load", not "domcontentloaded": X renders the signed-in timeline after DOMContentLoaded,
        // and a read that stops early returns its "Something went wrong" error page as content.
        await page.goto(url, { waitUntil: opts.waitUntil ?? "load", timeout: deps.navTimeoutMs ?? 30_000 });
        const finalUrl = page.url();
        if (looksLikeLoginPage(finalUrl)) {
          await profiles.markFailed(key);
          return { kind: "failed", message: profiles.failedMessage(key) };
        }
        const html = await page.content();
        if (/Something went wrong, but don(?:’|')t fret/.test(html)) {
          // Not a login failure, so the profile stays usable. Fail loudly instead of returning the error page.
          log(`hypercrawl: ${candidate.domain} returned its error page through the saved-login profile for ${url}; the page was not used`);
          return { kind: "failed", message: `${candidate.domain} returned an error page for this signed-in read; try again` };
        }
        return { kind: "page", html, finalUrl };
      } finally {
        await opened.close();
      }
    },
  };
}
