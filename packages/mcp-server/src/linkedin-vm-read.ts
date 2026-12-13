/**
 * hypercrawl_linkedin_read's fallback: when the Collector (the person's own
 * Chrome) is not connected, read the page in the tenant's LinkedIn server
 * profile (see linkedin-vm-profile.ts). Same URL allowlist, same result shape,
 * `source: "vm-profile"`. A signed-out profile fails loudly; it never returns
 * an empty page.
 */

import { normalizeLinkedInReadUrl } from "@hypercrawl/bridge";
import { buildCollectorReader, CollectorUnavailableError, type CollectorPage } from "./collector-client.js";
import { createLinkedInVmProfiles } from "./guided-login.js";
import type { LinkedInVmProfiles } from "./linkedin-vm-profile.js";

export type LinkedInPage = Omit<CollectorPage, "source"> & { source: CollectorPage["source"] | "vm-profile"; truncated?: true };
export type LinkedInReader = (url: string) => Promise<LinkedInPage>;

/** The subset of a Playwright page a read uses. */
interface ReadPage {
  goto(url: string, opts: { waitUntil: "domcontentloaded"; timeout: number }): Promise<unknown>;
  waitForLoadState?(state: "load", opts: { timeout: number }): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  evaluate<T>(fn: () => T): Promise<T>;
}

const RELOGIN = "LinkedIn signed this session out. Open linkedin.com in Chrome (sign in if needed) and press Save LinkedIn login again. " +
  "(Or run LinkedIn guided login: hypercrawl_auth {action:\"login_start\", platform:\"linkedin\"}.)";
const SIGNED_OUT_PATH = /^\/(?:login|authwall|checkpoint|uas\/|signup|m\/login|reauthentication)/i;
const MAX_HTML = 2 * 1024 * 1024;
const MAX_TEXT = 1024 * 1024;
const MEMBER_ID_PROFILE = /^\/in\/AC[A-Za-z0-9_-]{20,}\/$/;
const PROFILE_PATH = /^\/in\/[\w-]+\/$/;

/** True when LinkedIn answered with a sign-in, join or security-check page instead of content. */
export function looksSignedOut(finalUrl: string, title: string): boolean {
  let path = "";
  try { path = new URL(finalUrl).pathname; } catch { return true; }
  return SIGNED_OUT_PATH.test(path) || /^(?:LinkedIn Login|Sign Up|Security Verification)\b/i.test(title.trim());
}

export function buildVmProfileReader(
  profiles: Pick<LinkedInVmProfiles, "open">,
  tenantId: () => string,
  opts: { navTimeoutMs?: number; settleMs?: number; totalMs?: number } = {},
): LinkedInReader {
  return async (input) => {
    const url = normalizeLinkedInReadUrl(input);
    // Same display and window as the login, so LinkedIn sees one device.
    const profile = await profiles.open(tenantId(), { mode: "read", headless: false, wait: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const page = profile.browser.page as unknown as ReadPage;
      const read = async (): Promise<LinkedInPage> => {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: opts.navTimeoutMs ?? 30_000 });
        await page.waitForLoadState?.("load", { timeout: opts.settleMs ?? 10_000 }).catch(() => {});
        const finalUrl = page.url();
        const title = await page.title();
        if (looksSignedOut(finalUrl, title)) throw new Error(RELOGIN);
        let landed: string | undefined;
        // lenient drops tracking params LinkedIn appends (trk, trackingId) so a job
        // page that lands on the requested id still counts. The path and the
        // search identity (currentJobId and the rest of the allowlist) must match.
        try { landed = normalizeLinkedInReadUrl(finalUrl.replace(/\?isSelfProfile=(?:true|false)$/, ""), { lenient: true }); } catch { /* reported below */ }
        // A Sales Navigator member ID (/in/AC...) redirects to the member's named profile; that one
        // redirect is the point of the read. Every other page must land where it was asked.
        const followsMemberId = MEMBER_ID_PROFILE.test(new URL(url).pathname) && !!landed && PROFILE_PATH.test(new URL(landed).pathname)
          && !MEMBER_ID_PROFILE.test(new URL(landed).pathname);
        if (landed !== url && !followsMemberId) throw new Error("LinkedIn redirected the read to a different page; nothing was returned.");
        // Only the page's <main> (as the Collector does): the whole document carries megabytes
        // of scripts on the feed. Anything still over the limit is trimmed and marked, not refused.
        const snap = await page.evaluate(() => {
          const g = globalThis as unknown as { location: { pathname: string; href: string }; document: {
            querySelector(s: string): { outerHTML: string; innerText?: string; getAttribute?(n: string): string | null } | null;
            body?: { outerHTML: string; innerText?: string } } };
          const root = g.document.querySelector("main") ?? g.document.body;
          // The member's own named profile: the address once LinkedIn rewrites it, else the
          // page's contact-info link (/in/<slug>/overlay/contact-info/), which names the member.
          let profilePath: string | null = /^\/in\/AC/.test(g.location.pathname) ? null : g.location.pathname;
          if (!profilePath) {
            const a = g.document.querySelector('main a[href*="/overlay/contact-info"]');
            const href = a?.getAttribute?.("href");
            if (href) { try { profilePath = new URL(href, g.location.href).pathname; } catch { /* left null */ } }
          }
          return { html: root?.outerHTML ?? "", text: root?.innerText ?? "", profilePath };
        });
        let { html, text } = snap;
        if (!text.trim() || !html.trim()) throw new Error(`LinkedIn returned an empty page. ${RELOGIN}`);
        let resolved: string | undefined = followsMemberId ? landed : undefined;
        if (MEMBER_ID_PROFILE.test(new URL(url).pathname) && !resolved) {
          const slug = /^\/in\/([\w-]+)\//.exec(snap.profilePath ?? "")?.[1];
          if (!slug || /^AC/.test(slug)) throw new Error("LinkedIn showed this member-ID profile without the member's named profile; nothing was returned.");
          resolved = `https://www.linkedin.com/in/${slug}/`;
        }
        const truncated = html.length > MAX_HTML || text.length > MAX_TEXT;
        if (truncated) { html = html.slice(0, MAX_HTML); text = text.slice(0, MAX_TEXT); }
        // The requested canonical URL, not the tracking query LinkedIn appended.
        // A member-id read returns the named profile it resolved to.
        return { url: resolved ?? url, title, html, text, authenticated: true, source: "vm-profile", ...(truncated ? { truncated: true as const } : {}) };
      };
      const reading = read();
      reading.catch(() => {}); // a read still running at the deadline fails into the closed profile
      return await Promise.race([reading, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("LinkedIn read timed out on the server profile.")), opts.totalMs ?? 60_000);
      })]);
    } finally {
      if (timer) clearTimeout(timer);
      await profile.close();
    }
  };
}

/**
 * Collector first. Only when it is not configured or not reachable for this
 * tenant does the read move to the server profile; a Collector that answered
 * with a bad page is a real failure and stays one.
 */
export function withVmProfileFallback(collector: LinkedInReader, vm: LinkedInReader | undefined): LinkedInReader {
  if (!vm) return collector;
  return async (url) => {
    try {
      return await collector(url);
    } catch (err) {
      if (!(err instanceof CollectorUnavailableError)) throw err;
      return vm(url);
    }
  };
}

/** The production reader: Collector, then this tenant's server profile when one is configured. */
export function buildLinkedInReader(env: Record<string, string | undefined>, tenantId: () => string): LinkedInReader {
  const profiles = createLinkedInVmProfiles(env);
  return withVmProfileFallback(buildCollectorReader(env, tenantId), profiles ? buildVmProfileReader(profiles, tenantId) : undefined);
}
