/**
 * "Save <site> login" from the Collector for every site other than LinkedIn:
 * the person's cookies (plus Chrome's user agent and, optionally, the site's
 * localStorage) also go into a persistent server browser profile keyed by
 * (tenant, domain, account), behind that profile's sticky residential exit.
 * Signed-in crawls reopen that profile instead of injecting cookies into a
 * fresh browser, which is what sites end sessions for (site-profiles.ts).
 *
 * The encrypted sessions table is still written, after the profile, for
 * callers that only know cookies; that row is then marked as profile-seeded.
 */

import type { Cookie } from "@hypercrawl/bridge";
import { isLoginWall, normalizeHost, sessionAccount } from "@hypercrawl/registry";
import { assignAccountProxy, LoginAttemptLimiter } from "./account-proxy.js";
import { ProfileSeedError, siteProfileRoot, SiteProfiles, type ProfileKey } from "./site-profiles.js";

type Env = Record<string, string | undefined>;
export type StoredOrigin = { origin: string; localStorage: Array<{ name: string; value: string }> };
export interface SiteSeedExtras { userAgent?: string; localStorage?: StoredOrigin[] }

/** Caps on what one save may put into localStorage: origins, keys and bytes. */
export const MAX_SEED_ORIGINS = 4;
export const MAX_SEED_KEYS = 200;
export const MAX_SEED_STORAGE_BYTES = 256 * 1024;
const USER_AGENT = /^[\x20-\x7e]{10,512}$/;

/** The profile account for a sessions-table account: sites without an id rule share "default". */
export function profileAccount(account: string): string {
  return account || "default";
}

function belongsTo(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** Validate the optional userAgent and localStorage of an untrusted save body for `domain`. */
export function parseSiteSeedExtras(domain: string, body: unknown): { ok: true; value: SiteSeedExtras } | { ok: false; error: string } {
  const raw = (body ?? {}) as { userAgent?: unknown; localStorage?: unknown };
  const value: SiteSeedExtras = {};
  if (raw.userAgent !== undefined) {
    if (typeof raw.userAgent !== "string" || !USER_AGENT.test(raw.userAgent)) return { ok: false, error: "'userAgent' must be the browser's user agent string" };
    value.userAgent = raw.userAgent;
  }
  if (raw.localStorage === undefined) return { ok: true, value };
  if (!Array.isArray(raw.localStorage) || raw.localStorage.length > MAX_SEED_ORIGINS) {
    return { ok: false, error: `'localStorage' must be an array of at most ${MAX_SEED_ORIGINS} origins` };
  }
  const origins: StoredOrigin[] = [];
  let keys = 0;
  for (const o of raw.localStorage as Array<{ origin?: unknown; localStorage?: unknown }>) {
    let url: URL;
    try { url = new URL(String(o?.origin)); } catch { return { ok: false, error: "'localStorage' origins must be https URLs" }; }
    if (url.protocol !== "https:" || url.origin !== o.origin || !belongsTo(normalizeHost(url.hostname), domain)) {
      return { ok: false, error: `localStorage origin ${String(o?.origin)} does not belong to ${domain}` };
    }
    if (!Array.isArray(o.localStorage)) return { ok: false, error: `localStorage for ${url.origin} must be an array` };
    const items = o.localStorage as Array<{ name?: unknown; value?: unknown }>;
    if (items.some((i) => typeof i?.name !== "string" || typeof i?.value !== "string")) {
      return { ok: false, error: `localStorage items for ${url.origin} need string 'name' and 'value'` };
    }
    keys += items.length;
    origins.push({ origin: url.origin, localStorage: items.map((i) => ({ name: i.name as string, value: i.value as string })) });
  }
  if (keys > MAX_SEED_KEYS) return { ok: false, error: `too many localStorage keys (${keys}); the limit is ${MAX_SEED_KEYS}` };
  if (Buffer.byteLength(JSON.stringify(origins)) > MAX_SEED_STORAGE_BYTES) return { ok: false, error: `localStorage exceeds ${MAX_SEED_STORAGE_BYTES} bytes` };
  if (origins.length) value.localStorage = origins;
  return { ok: true, value };
}

/** A sign-in page on any site: the per-site rule (session-accounts.ts) first, then common login paths. */
const LOGIN_PATH = /(^|\/)(login|log-in|signin|sign-in|sign_in|logon)(\/|\.|$)/i;
export function looksLikeLoginPage(finalUrl: string): boolean {
  if (isLoginWall(finalUrl)) return true;
  try { return LOGIN_PATH.test(new URL(finalUrl).pathname); } catch { return false; }
}

/** An error the REST route returns with its own status and message. */
export class SiteSeedError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "SiteSeedError";
  }
}

export interface SiteSessionSeeder {
  seed(domain: string, cookies: Cookie[], extras: SiteSeedExtras): Promise<{ account: string; storedIn: "server-site-profile" }>;
}

/** Open the site's root in the profile; a sign-in page there is the reason to refuse the login. */
export function siteRootVerify(domain: string, navTimeoutMs = 30_000): (p: unknown) => Promise<string | undefined> {
  return async (p) => {
    const page = p as VerifyPage;
    await page.goto(`https://${domain}/`, { waitUntil: "domcontentloaded", timeout: navTimeoutMs });
    return looksLikeLoginPage(page.url())
      ? `${domain} did not accept this login on the server (it showed a sign-in page). Nothing was kept. Check that Chrome is still signed in to ${domain}, then press Save again.`
      : undefined;
  };
}

interface VerifyPage { goto(url: string, opts: { waitUntil: "domcontentloaded"; timeout: number }): Promise<unknown>; url(): string }
const STATUS: Record<ProfileSeedError["phase"], number> = { busy: 409, open: 503, verify: 422, apply: 502 };

/**
 * Seed the calling tenant's profile for (domain, account). The account comes
 * from the site's user cookie, as the sessions table keys it, and `tenantId`
 * is read per call inside the REST façade's tenant context.
 */
export function buildSiteSessionSeeder(
  profiles: Pick<SiteProfiles, "seed">,
  tenantId: () => string,
  opts: { navTimeoutMs?: number; limiter?: LoginAttemptLimiter; now?: () => number } = {},
): SiteSessionSeeder {
  const limiter = opts.limiter ?? new LoginAttemptLimiter(6);
  return {
    async seed(rawDomain, cookies, extras) {
      const domain = normalizeHost(rawDomain);
      const tenant = tenantId();
      const who = sessionAccount(domain, cookies);
      if (who.known && !who.signedIn) throw new SiteSeedError(400, `${domain} looks signed out in this browser; sign in, then save again`);
      const account = who.known ? who.account : "";
      try {
        limiter.take(`${tenant}:${domain}:seed`, (opts.now ?? Date.now)());
      } catch (err) {
        throw new SiteSeedError(429, (err as Error).message);
      }
      const verify = siteRootVerify(domain, opts.navTimeoutMs);
      const key: ProfileKey = { tenantId: tenant, domain, account: profileAccount(account) };
      try {
        await profiles.seed(key, { cookies, verify, ...extras }, opts.navTimeoutMs ? { navTimeoutMs: opts.navTimeoutMs } : {});
      } catch (err) {
        if (!(err instanceof ProfileSeedError)) throw err;
        throw new SiteSeedError(STATUS[err.phase], err.phase === "apply" ? `could not confirm the ${domain} login on the server: ${err.message}` : err.message);
      }
      return { account, storedIn: "server-site-profile" };
    },
  };
}

/**
 * The process's one SiteProfiles per root (HYPERCRAWL_PROFILE_DIR, else the
 * LinkedIn directory), or undefined when neither is set. Saves and crawls must
 * share it: a profile directory is single-writer and the lock lives here. The
 * exit is the account-proxy sticky exit for (tenant, domain, "profile:<account>").
 */
const byRoot = new Map<string, SiteProfiles>();
export function createSiteProfiles(env: Env): SiteProfiles | undefined {
  const root = siteProfileRoot(env);
  if (!root) return undefined;
  let profiles = byRoot.get(root);
  if (!profiles) {
    profiles = new SiteProfiles({
      root,
      resolveExit: (key) => assignAccountProxy({ env, tenantId: key.tenantId, platform: key.domain, label: `profile:${key.account}`, existing: [] }),
      messages: { busy: "this site's server browser profile is in use by another save or crawl; try again shortly" },
    });
    byRoot.set(root, profiles);
  }
  return profiles;
}
