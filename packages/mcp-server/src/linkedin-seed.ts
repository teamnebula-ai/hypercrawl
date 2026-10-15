/**
 * "Save LinkedIn login" from the Collector extension: the person's Chrome
 * cookies for linkedin.com go into this tenant's persistent LinkedIn server
 * profile (linkedin-vm-profile.ts), and nowhere else. They are never written to
 * the generic sessions table or the account pool.
 *
 * Known risk, accepted by the owner: Chrome and the server then share one
 * LinkedIn session, and LinkedIn has ended sessions that appear in a fresh
 * browser. The profile keeps the documented mitigation: one persistent profile
 * per tenant, always on the same sticky residential exit, so after the first
 * visit it is one steady device. Guided login stays available as the
 * alternative that mints a separate server session.
 */

import { CookieSchema, type Cookie } from "@hypercrawl/bridge";
import { isLinkedInDomain } from "@hypercrawl/core";
import { LoginAttemptLimiter } from "./account-proxy.js";
import type { LinkedInVmProfiles } from "./linkedin-vm-profile.js";
import { ProfileSeedError } from "./site-profiles.js";
import { looksSignedOut } from "./linkedin-vm-read.js";

/** A signed-in linkedin.com carries a few dozen cookies. */
export const MAX_LINKEDIN_SEED_COOKIES = 100;
const MAX_VALUE_BYTES = 4096;
const MAX_TOTAL_BYTES = 64 * 1024;
const FEED_URL = "https://www.linkedin.com/feed/";

/** An error the REST route returns with its own status and message. */
export class LinkedInSeedError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "LinkedInSeedError";
  }
}

export type LinkedInSeedInput = { ok: true; cookies: Cookie[]; userAgent?: string } | { ok: false; error: string };

/** A browser user agent: printable ASCII, bounded. */
const USER_AGENT = /^[\x20-\x7e]{10,512}$/;

/** Validate an untrusted save body: LinkedIn cookies only, li_at required, bounded. */
export function parseLinkedInSeed(body: unknown): LinkedInSeedInput {
  const raw = (body ?? {}) as { domain?: unknown; cookies?: unknown; userAgent?: unknown };
  if (typeof raw.domain !== "string" || !isLinkedInDomain(raw.domain)) return { ok: false, error: "'domain' must be linkedin.com" };
  if (!Array.isArray(raw.cookies) || raw.cookies.length === 0) {
    return { ok: false, error: "no LinkedIn cookies; sign in to linkedin.com in Chrome first" };
  }
  if (raw.cookies.length > MAX_LINKEDIN_SEED_COOKIES) {
    return { ok: false, error: `too many cookies (${raw.cookies.length}); the limit is ${MAX_LINKEDIN_SEED_COOKIES}` };
  }
  const parsed = CookieSchema.array().safeParse(raw.cookies);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `malformed cookies at ${issue?.path.join(".") ?? ""}: ${issue?.message ?? "invalid"}` };
  }
  const cookies = parsed.data;
  const foreign = cookies.filter((c) => !isLinkedInDomain(c.domain));
  if (foreign.length) return { ok: false, error: `not LinkedIn cookies: ${foreign.map((c) => `${c.name} (${c.domain})`).join(", ")}` };
  const big = cookies.filter((c) => Buffer.byteLength(c.value) > MAX_VALUE_BYTES);
  if (big.length) return { ok: false, error: `cookie values over ${MAX_VALUE_BYTES} bytes: ${big.map((c) => c.name).join(", ")}` };
  if (Buffer.byteLength(JSON.stringify(cookies)) > MAX_TOTAL_BYTES) return { ok: false, error: `cookies exceed ${MAX_TOTAL_BYTES} bytes` };
  if (!cookies.some((c) => c.name === "li_at" && c.value)) {
    return { ok: false, error: "no li_at cookie: Chrome is not signed in to LinkedIn. Sign in at linkedin.com, then save again." };
  }
  if (raw.userAgent !== undefined && (typeof raw.userAgent !== "string" || !USER_AGENT.test(raw.userAgent))) {
    return { ok: false, error: "'userAgent' must be the browser's user agent string" };
  }
  return { ok: true, cookies, ...(typeof raw.userAgent === "string" ? { userAgent: raw.userAgent } : {}) };
}

/** The subset of a Playwright page the confirmation uses. */
interface SeedPage {
  goto(url: string, opts: { waitUntil: "domcontentloaded"; timeout: number }): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
}

export interface LinkedInSessionSeeder {
  /** Seed or refresh: cookies overwrite same-named ones; the rest of the profile is kept. */
  seed(cookies: Cookie[], userAgent?: string): Promise<{ domain: string; cookieCount: number; droppedOversized: string[]; storedIn: "server-linkedin-profile" }>;
}

const NOT_ACCEPTED = "LinkedIn did not accept this login on the server (it showed a sign-in or security check page). " +
  "Nothing was kept. Check that Chrome is still signed in to LinkedIn, or use LinkedIn guided login instead.";
const STATUS: Record<ProfileSeedError["phase"], number> = { busy: 409, open: 503, verify: 422, apply: 502 };

/**
 * Seed the calling tenant's profile. `tenantId` is read per call, inside the
 * REST façade's tenant context, so a key only ever reaches its own profile.
 */
export function buildLinkedInSessionSeeder(
  profiles: Pick<LinkedInVmProfiles, "seed">,
  tenantId: () => string,
  opts: { navTimeoutMs?: number; limiter?: LoginAttemptLimiter; now?: () => number } = {},
): LinkedInSessionSeeder {
  // Repeated sign-ins from a new device are what get an account checked. Six
  // an hour leaves room for the Collector's refresh (at most one per 10 min).
  const limiter = opts.limiter ?? new LoginAttemptLimiter(6);
  const verify = async (p: unknown): Promise<string | undefined> => {
    const page = p as SeedPage;
    await page.goto(FEED_URL, { waitUntil: "domcontentloaded", timeout: opts.navTimeoutMs ?? 30_000 });
    const finalUrl = page.url();
    const title = await page.title();
    let onFeed = false;
    try { onFeed = new URL(finalUrl).pathname.startsWith("/feed"); } catch { /* not a URL: not the feed */ }
    return onFeed && !looksSignedOut(finalUrl, title) ? undefined : NOT_ACCEPTED;
  };
  return {
    async seed(cookies, userAgent) {
      const tenant = tenantId();
      try {
        limiter.take(`${tenant}:linkedin:seed`, (opts.now ?? Date.now)());
      } catch (err) {
        throw new LinkedInSeedError(429, (err as Error).message);
      }
      try {
        await profiles.seed(tenant, { cookies, ...(userAgent ? { userAgent } : {}), verify }, opts.navTimeoutMs ? { navTimeoutMs: opts.navTimeoutMs } : {});
      } catch (err) {
        if (!(err instanceof ProfileSeedError)) throw err;
        const msg = err.phase === "apply" ? `could not confirm the LinkedIn login on the server: ${err.message}` : err.message;
        throw new LinkedInSeedError(STATUS[err.phase], msg);
      }
      return { domain: "linkedin.com", cookieCount: cookies.length, droppedOversized: [], storedIn: "server-linkedin-profile" };
    },
  };
}
