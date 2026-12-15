/**
 * Which residential exit a social account lives on.
 *
 * A platform judges a login partly by where it comes from. An account that logs in
 * from one IP, retries from another and then reads from a third looks taken over,
 * and an account that shares the busy exit every generic crawl uses inherits that
 * exit's reputation. So each pooled account gets ONE exit for life: its login, every
 * retry and all of its reads.
 *
 * Two IPRoyal shapes are supported:
 *  - fixed exits (`HYPERCRAWL_PROXIES=a,b,c`): pick one, preferring exits that are not
 *    the shared native/generic exit and that no other account of the same platform
 *    already holds, so accounts do not vouch for each other;
 *  - a rotating template with `{session}`: fill it with a stable per-account session
 *    id, which IPRoyal keeps on one IP for the session's lifetime.
 * An account already in the pool keeps the exit it was saved with. No exit at all is
 * an error: a social login from the server's own datacenter IP is worse than none.
 *
 * Geo near the owner: any of these exits may carry `{country}`, `{region}`, `{city}`
 * (core `fillProxyGeo`), filled from the caller's geo or the operator's
 * `HYPERCRAWL_PROXY_HOME_GEO`, for every platform. A template that needs a part
 * neither supplies is refused rather than pinned with a literal placeholder.
 */

import { createHash } from "node:crypto";
import { envProxyPoolUrls, fillProxyGeo, parseProxyGeo, proxyGeoCase, type ProxyGeo } from "@hypercrawl/core";
import { siteNativeProxy } from "./browser-capture.js";

type Env = Record<string, string | undefined>;

export interface PinnedAccount {
  platform: string;
  label: string;
  proxyUrl?: string;
}

/** host:port of a proxy URL, ignoring credentials; the identity of an exit. */
function exitOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port}`;
  } catch {
    return url;
  }
}

function stableId(tenantId: string, platform: string, label: string): string {
  return createHash("sha256").update(`${tenantId}:${platform}:${label}`).digest("hex").slice(0, 12);
}

export interface AssignAccountProxyInput {
  env: Env;
  tenantId: string;
  platform: string;
  label: string;
  existing: PinnedAccount[];
  /** Where the account's owner is; falls back to HYPERCRAWL_PROXY_HOME_GEO. */
  geo?: ProxyGeo;
}

/** The pinned exit URL for an account (see {@link assignAccountExit}). */
export function assignAccountProxy(input: AssignAccountProxyInput): string {
  return assignAccountExit(input).proxyUrl;
}

/**
 * The pinned exit for an account plus the geo its template was filled with (null when
 * the exit has no geo placeholders, or the account already had a pin).
 */
export function assignAccountExit(input: AssignAccountProxyInput): { proxyUrl: string; proxyGeo: ProxyGeo | null } {
  const { env, tenantId, platform, label, existing } = input;
  const mine = existing.find((a) => a.platform === platform && a.label === label && a.proxyUrl);
  if (mine?.proxyUrl) return { proxyUrl: mine.proxyUrl, proxyGeo: null };
  const exit = chooseExit(env, tenantId, platform, label, existing);
  const geo = input.geo && Object.values(input.geo).some(Boolean) ? input.geo : parseProxyGeo(env.HYPERCRAWL_PROXY_HOME_GEO);
  return fillProxyGeo(exit, geo, { case: proxyGeoCase(env) });
}

function chooseExit(env: Env, tenantId: string, platform: string, label: string, existing: PinnedAccount[]): string {

  // Cloud Run may enable Instagram without changing generic crawl egress.
  const instagramExit = platform === "instagram" ? env.HYPERCRAWL_INSTAGRAM_PROXY?.trim() : undefined;
  if (instagramExit) {
    const pinned = instagramExit.split("{session}").join(stableId(tenantId, platform, label));
    if (!exitCredentials(pinned)) throw new Error("HYPERCRAWL_INSTAGRAM_PROXY must be a supported proxy URL");
    return pinned;
  }

  // A per-site exit (HYPERCRAWL_NATIVE_PROXY_<HOST>) wins for that site's profile, as it does
  // for native captures. It is used as written, since it carries its own sticky session.
  const siteExit = siteNativeProxy(env, `https://${platform}/`);
  if (siteExit) return siteExit;

  const id = stableId(tenantId, platform, label);
  const shared = [env.HYPERCRAWL_NATIVE_PROXY, env.HYPERCRAWL_PROXY].map((s) => s?.trim()).filter(Boolean) as string[];
  const pool = envProxyPoolUrls(env);
  const sticky = [...shared, ...pool].find((u) => u.includes("{session}"));
  if (sticky) return sticky.split("{session}").join(id);

  const candidates = pool.length ? pool : shared;
  if (!candidates.length) {
    throw new Error("no residential proxy is configured (HYPERCRAWL_PROXIES / HYPERCRAWL_NATIVE_PROXY); refusing a social login from the server's own IP");
  }
  const sharedExits = new Set(shared.map(exitOf));
  const dedicated = candidates.filter((u) => !sharedExits.has(exitOf(u)));
  const choices = dedicated.length ? dedicated : candidates;
  const load = (u: string) => existing.filter((a) => a.platform === platform && a.proxyUrl && exitOf(a.proxyUrl) === exitOf(u)).length;
  const fewest = Math.min(...choices.map(load));
  const least = choices.filter((u) => load(u) === fewest);
  return least[parseInt(id, 16) % least.length]!;
}

/** An exit as Unipile's account connect takes it (`proxy` on POST /api/v1/accounts). */
export interface ExitCredentials {
  protocol: "http" | "https" | "socks5";
  host: string;
  port: number;
  username?: string;
  password?: string;
}

const EXIT_PROTOCOLS: Record<string, ExitCredentials["protocol"]> = {
  "http:": "http", "https:": "https", "socks5:": "socks5", "socks5h:": "socks5",
};

/**
 * Split a pinned exit URL into its parts, or null when it is not one Unipile can
 * use (unknown scheme, no host, no explicit port). Never guesses a default port:
 * a wrong one would send the account out of some other door.
 */
export function exitCredentials(proxyUrl: string): ExitCredentials | null {
  let u: URL;
  try {
    u = new URL(proxyUrl);
  } catch {
    return null;
  }
  const protocol = EXIT_PROTOCOLS[u.protocol];
  const port = Number(u.port);
  if (!protocol || !u.hostname || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    protocol, host: u.hostname, port,
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
  };
}

/** Too many login attempts for one account; the REST surface answers 429. */
export class LoginLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoginLimitError";
  }
}

/** At most `max` login attempts per account per `windowMs`; platforms lock accounts that retry fast. */
export class LoginAttemptLimiter {
  private readonly attempts = new Map<string, number[]>();

  constructor(private readonly max = 3, private readonly windowMs = 60 * 60_000) {}

  /** Throws when the account is over its budget; otherwise records this attempt. */
  take(key: string, now: number): void {
    const recent = (this.attempts.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.max) {
      const minutes = Math.ceil((recent[0]! + this.windowMs - now) / 60_000);
      throw new LoginLimitError(`${this.max} login attempts for this account in the last hour; wait ${minutes} min so the platform does not lock it`);
    }
    recent.push(now);
    this.attempts.set(key, recent);
  }
}
