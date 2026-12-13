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

/** A stored login older than this, with no fresh Collector delivery, is stale. */
export const STORED_SESSION_STALE_MS = 14 * 24 * 60 * 60 * 1000;

const AUTH_COOKIE_NAMES = new Set(["auth_token", "sessionid", "xs", "c_user", "li_at"]);

interface StoredCookie {
  name?: unknown;
  expires?: unknown;
}

interface StoredState {
  cookies?: unknown[];
  savedAt?: string | Date;
  failedAt?: string | Date | null;
}

export type CollectorSignal = "live" | "unavailable" | "empty" | "not_connected";

export interface CookieAccess {
  source: "collector" | "stored";
  cookieCount: number;
  collector: CollectorSignal;
  /** ISO time the stored row was last written. Absent for a live Collector read. */
  savedAt?: string;
  ageSeconds?: number;
  /** True when the stored row is older than STORED_SESSION_STALE_MS. */
  stale?: boolean;
  /** Present on a stored fallback so callers cannot miss that this is not a fresh sync. */
  warning?: string;
}

interface CookieSources {
  getCookies?: (domain: string) => Promise<unknown[]>;
  authLoad?: (domain: string) => Promise<StoredState | null>;
}

function stamp(value: string | Date | null | undefined): string | undefined {
  if (value == null || value === "") return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function collectorPhrase(signal: Exclude<CollectorSignal, "live">): string {
  if (signal === "unavailable") return "collector unavailable";
  if (signal === "empty") return "collector connected but nothing received";
  return "collector not connected";
}

/** Why a stored session is known to be dead, or undefined when it might still work. */
export function storedSessionExpiry(state: StoredState, now: number): string | undefined {
  const failedAt = stamp(state.failedAt);
  if (failedAt) return `a previous open landed on the sign-in page (${failedAt})`;
  const dated = (state.cookies ?? []).filter(
    (cookie): cookie is StoredCookie & { name: string; expires: number } => {
      if (!cookie || typeof cookie !== "object") return false;
      const row = cookie as StoredCookie;
      return typeof row.name === "string" &&
        AUTH_COOKIE_NAMES.has(row.name) &&
        typeof row.expires === "number" &&
        row.expires > 0;
    },
  );
  if (dated.some((cookie) => cookie.expires * 1000 < now)) return "an authentication cookie is past its expiry";
  return undefined;
}

/** Inspect available authentication without returning cookie values to the caller. */
export async function cookieAccess(domain: string, sources: CookieSources, now = Date.now()): Promise<CookieAccess> {
  if (isLinkedInDomain(domain)) throw new Error(LINKEDIN_COOKIE_CHECK);
  let collector: CollectorSignal = sources.getCookies ? "empty" : "not_connected";
  if (sources.getCookies) {
    try {
      const cookies = await sources.getCookies(domain);
      if (cookies.length) return { source: "collector", cookieCount: cookies.length, collector: "live" };
      collector = "empty";
    } catch (error) {
      // Missing browser connectivity is recoverable. Consent/permission errors
      // and other Collector failures must not be hidden by an older session.
      if (!(error instanceof Error) || !/^bridge_unavailable\b/.test(error.message)) throw error;
      collector = "unavailable";
    }
  }
  const state = await sources.authLoad?.(domain);
  if (!state?.cookies?.length) {
    throw new Error(
      `No cookies available for ${domain}. ${collectorPhrase(collector as Exclude<CollectorSignal, "live">)}. ` +
      "Save this site's login with the Collector, then use hypercrawl_auth {action:\"list\"} to verify the stored session.",
    );
  }
  const expired = storedSessionExpiry(state, now);
  const savedAt = stamp(state.savedAt);
  const ageMs = savedAt ? Math.max(0, now - Date.parse(savedAt)) : undefined;
  const ageSeconds = ageMs === undefined ? undefined : Math.floor(ageMs / 1000);
  const signal = collectorPhrase(collector as Exclude<CollectorSignal, "live">);
  const when = savedAt
    ? ` Stored session saved at ${savedAt}${ageSeconds === undefined ? "" : ` (${ageSeconds} seconds ago)`}.`
    : " Stored session has no saved time.";
  if (expired) {
    throw new Error(
      `Stored session for ${domain} is expired: ${expired}. ${signal}.${when} ` +
      "Save a fresh login in the Collector. This is not a usable session.",
    );
  }
  const stale = ageMs !== undefined && ageMs > STORED_SESSION_STALE_MS;
  return {
    source: "stored",
    cookieCount: state.cookies.length,
    collector,
    ...(savedAt ? { savedAt } : {}),
    ...(ageSeconds === undefined ? {} : { ageSeconds }),
    ...(stale ? { stale: true } : {}),
    warning: `${signal}.${when} This is not a fresh sync.`,
  };
}
