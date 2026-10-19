import type { Cookie } from "@hypercrawl/bridge";
import { isLinkedInDomain, LINKEDIN_PROFILE_REQUIRED } from "@hypercrawl/core";
import type { BrowserSessionStore } from "./browser-sessions.js";
import { parseSessionImport } from "./session-import.js";

type SaveLogin = (domain: string, cookies: Cookie[]) => Promise<{ domain: string; cookieCount: number }>;
type CookiePage = {
  context?: () => { cookies: () => Promise<Cookie[]> };
  browserContext?: () => { cookies: () => Promise<Cookie[]> };
};

/**
 * Multi-label public suffixes and single-label hosts. This is a conservative built-in
 * list of common registries, not the full Public Suffix List; a domain outside it is
 * still validated by parseSessionImport.
 */
const PUBLIC_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk", "plc.uk",
  "com.au", "net.au", "org.au", "edu.au", "gov.au",
  "co.jp", "ne.jp", "or.jp", "co.nz", "org.nz", "co.in", "net.in", "org.in",
  "co.kr", "or.kr", "com.br", "com.mx", "com.cn", "com.tw", "com.hk", "com.sg",
  "com.tr", "com.ar", "co.za", "co.il", "com.ph",
]);

export function isPublicSuffixHost(host: string): boolean {
  const labels = host.split(".");
  if (labels.length < 2) return true;
  return PUBLIC_SUFFIXES.has(host);
}

/** Capture in the server process; callers receive metadata, never cookie values. */
export async function saveBrowserLogin(
  store: BrowserSessionStore, id: string, tenantId: string, domain: string, save: SaveLogin,
): Promise<{ domain: string; cookieCount: number }> {
  const session = store.get(id, tenantId);
  if (!session) throw new Error("no open browser session for this tenant");
  const host = domain.toLowerCase().replace(/^\./, "");
  // LinkedIn cookies never enter the cookie store; they go through the tenant profile path.
  if (isLinkedInDomain(host)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  // A bare public suffix (co.uk, com.au) or a single label would match every site under it.
  if (isPublicSuffixHost(host)) throw new Error("refusing a public suffix as a login domain");
  // Validate the requested host before reading any browser credentials.
  const validation = parseSessionImport({ domain: host, cookies: [{ name: "check", value: "", domain: host, path: "/" }] });
  if (!validation.ok) throw new Error(validation.error);
  const url = new URL(session.driver.currentUrl());
  if (url.protocol !== "https:" || !(url.hostname === host || url.hostname.endsWith(`.${host}`))) {
    throw new Error("browser must be on the requested HTTPS domain before saving its login");
  }
  if (/\/(?:login|signin|sign-in|authwall|checkpoint)(?:\/|$)/i.test(url.pathname)) {
    throw new Error("finish signing in before saving this browser login");
  }
  const page = session.drivable.page as unknown as CookiePage;
  const context = page.context?.() ?? page.browserContext?.();
  if (!context) throw new Error("this browser backend cannot capture cookies");
  const cookies = (await context.cookies()).filter((cookie) => {
    const cookieHost = cookie.domain.toLowerCase().replace(/^\./, "");
    return cookieHost === host || cookieHost.endsWith(`.${host}`);
  });
  const parsed = parseSessionImport({ domain: host, cookies });
  if (!parsed.ok) throw new Error(parsed.error);
  const saved = await save(parsed.domain, parsed.cookies);
  return { domain: saved.domain, cookieCount: saved.cookieCount };
}
