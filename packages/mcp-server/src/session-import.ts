/**
 * Validate a session the Collector extension pushes to `POST /v1/sessions`.
 *
 * The extension used to be reachable only through the WebSocket bridge on
 * ws://localhost, which works when HyperCrawl runs on the same machine as the
 * browser. The hosted server runs on a VM, where no extension can ever reach
 * that socket, so every capture from it timed out. Pushing over HTTPS with an
 * API key fixes that, and makes the request body untrusted input: this parser
 * decides what may be stored.
 */

import { CookieSchema, type Cookie } from "@hypercrawl/bridge";
import { normalizeHost, sessionAccount, signedOutError } from "@hypercrawl/registry";

/** A signed-in site sets a few dozen cookies; thousands means the wrong input. */
export const MAX_IMPORT_COOKIES = 500;

export type SessionImport =
  | { ok: true; domain: string; cookies: Cookie[] }
  | { ok: false; error: string };

/** A bare host with at least two labels: `linkedin.com`, never a URL or `localhost`. */
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/**
 * True when a cookie set for `cookieDomain` is sent to `host`, or to one of
 * its subdomains. `.linkedin.com` belongs to `www.linkedin.com` (parent), and
 * `m.linkedin.com` belongs to `linkedin.com` (child); `evillinkedin.com` does
 * not belong to `linkedin.com`.
 */
function belongsTo(cookieDomain: string, host: string): boolean {
  const c = normalizeHost(cookieDomain.replace(/^\./, ""));
  return c === host || c.endsWith(`.${host}`) || host.endsWith(`.${c}`);
}

export function parseSessionImport(body: unknown): SessionImport {
  const raw = (body ?? {}) as { domain?: unknown; cookies?: unknown };
  if (typeof raw.domain !== "string") return { ok: false, error: "body requires a 'domain' string" };
  const domain = normalizeHost(raw.domain.replace(/^\./, ""));
  if (!HOST.test(domain)) {
    return { ok: false, error: `'domain' must be a bare host like linkedin.com, got '${raw.domain}'` };
  }

  if (!Array.isArray(raw.cookies)) return { ok: false, error: "body requires a 'cookies' array" };
  if (raw.cookies.length === 0) {
    // Storing an empty session would look like a saved login and crawl as a
    // logged-out visitor, which is the failure this route exists to fix.
    return { ok: false, error: `no cookies for ${domain}; sign in to the site in your browser first` };
  }
  if (raw.cookies.length > MAX_IMPORT_COOKIES) {
    return { ok: false, error: `too many cookies (${raw.cookies.length}); the limit is ${MAX_IMPORT_COOKIES}` };
  }

  const parsed = CookieSchema.array().safeParse(raw.cookies);
  if (!parsed.success) {
    const where = parsed.error.issues[0]?.path.join(".") ?? "";
    return { ok: false, error: `malformed cookies at ${where}: ${parsed.error.issues[0]?.message ?? "invalid"}` };
  }

  const foreign = parsed.data.filter((c) => !belongsTo(c.domain, domain));
  if (foreign.length > 0) {
    const names = foreign.map((c) => `${c.name} (${c.domain})`).join(", ");
    return { ok: false, error: `cookies do not belong to ${domain}: ${names}` };
  }
  // A save from a signed-out browser carries cookies but no login. Storing it
  // would push a working login down the list for nothing, so refuse it.
  const who = sessionAccount(domain, parsed.data);
  if (who.known && !who.signedIn) return { ok: false, error: signedOutError(domain, who.missing) };
  return { ok: true, domain, cookies: parsed.data };
}
