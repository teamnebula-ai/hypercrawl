/**
 * Try each saved login for a site until one gets past the login page.
 *
 * A tenant can hold several people's logins for one site (one row per account).
 * When the first one has been signed out, the crawl lands on the site's login
 * page. Instead of returning that page, mark the login failed (the cookies are
 * kept, it is only tried last from now on) and retry with the next account.
 */

import { isLoginWall, type StorageState } from "@hypercrawl/registry";

export interface LoginCandidate {
  /** The saved row's domain and account, so a failure marks exactly that row. */
  domain: string;
  account: string;
  state: StorageState;
}

export interface RenderedPage {
  html: string;
  finalUrl: string;
}

export interface SessionFallbackDeps {
  /** Every saved login for the URL's host, best first. */
  candidates: (host: string) => Promise<LoginCandidate[]>;
  /** Fetch with one login, or none. */
  fetch: (url: string, state: StorageState | undefined) => Promise<RenderedPage>;
  /** Note that a login landed on the login page. Must not delete it. */
  markFailed: (candidate: LoginCandidate) => Promise<void>;
  onError?: (msg: string) => void;
}

/**
 * Fetch `url` with the first saved login, falling back to the next account on
 * a login wall. With no saved login it fetches once without one. When every
 * login hits the wall it returns the last login-wall page, so the caller still
 * sees what the site showed.
 */
export async function fetchWithLoginFallback(url: string, deps: SessionFallbackDeps): Promise<RenderedPage> {
  const log = deps.onError ?? ((msg: string) => console.error(msg));
  const host = new URL(url).hostname;
  const candidates = await deps.candidates(host);
  if (candidates.length === 0) return deps.fetch(url, undefined);

  let last: RenderedPage | undefined;
  for (const candidate of candidates) {
    last = await deps.fetch(url, candidate.state);
    if (!isLoginWall(last.finalUrl)) return last;
    log(`hypercrawl: saved ${candidate.domain} login ${candidate.account || "(no id)"} hit the login page; trying the next one`);
    try {
      await deps.markFailed(candidate);
    } catch (err) {
      log(`hypercrawl: could not mark the ${candidate.domain} login failed: ${(err as Error).message}`);
    }
  }
  log(`hypercrawl: every saved ${host} login hit the login page; save a fresh login from the Collector`);
  return last!;
}
