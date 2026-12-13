import { isLinkedInDomain, LINKEDIN_PROFILE_REQUIRED } from "@hypercrawl/core";
/**
 * Unify the two authed-session sources behind ONE resolution order.
 *
 * `hypercrawl_auth_save` (and the CLI `auth save`) persist a captured session to
 * the encrypted per-tenant DB store (`@hypercrawl/registry` `getSession`). The
 * served MCP crawl historically seeded authed contexts ONLY from GCP Secret
 * Manager (`session__<domain>`), so a session captured through `auth_save` was
 * never actually used by the served crawl. This resolver closes that gap:
 *
 *   1. DB-first — the encrypted `(tenant, domain)` store, when a DB is configured.
 *      This is what `auth_save` writes, so a captured session is now honored.
 *   2. Secret Manager — the legacy GCP source, kept as a fallback for existing
 *      deploys whose sessions live there.
 *   3. None — a plain unauthed fetch.
 *
 * A genuinely-absent session (DB miss, Secret-Manager NOT_FOUND) degrades to the
 * next source and finally to unauthed — a missing session must never fail a crawl.
 * A real misconfiguration on the Secret Manager path (permission/transport, i.e.
 * NOT a `SessionUnavailableError`) still propagates so it fails loud rather than
 * silently crawling unauthed. A DB error is logged loud and falls through (the DB
 * being unreachable should not take out a crawl that Secret Manager could serve).
 *
 * Pure + injectable: the two source lookups and the logger are seams, so the
 * order is unit-tested with fakes and no network/DB.
 */

import { getSession as dbGetSession } from "@hypercrawl/registry";
import { loadSession as smLoadSession, SessionUnavailableError } from "./secrets.js";
import type { StorageState } from "@hypercrawl/registry";

export type SessionSource = "db" | "secret" | "none";

export interface ResolvedSession {
  /** The authed storageState to seed the context with, or undefined for unauthed. */
  storageState?: StorageState;
  /** Which source served it (for logging/attribution). */
  source: SessionSource;
}

export interface ResolveAuthedSessionOptions {
  /** Host the crawl is for (raw, including any leading www. — the DB/secret
   *  lookups walk exact-host-then-parent so the caller must not strip it). */
  domain: string;
  /** Tenant to look the DB session up under (per-request tenancy or the default). */
  tenantId: string;
  /** Whether a DB is configured (DATABASE_URL present) — skip the DB lookup when not. */
  hasDb: boolean;
  /** GCP project — enables the Secret Manager fallback when set. */
  gcpProject?: string | undefined;
  /** Env for the Secret Manager lookup (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /** DB session lookup seam (defaults to the registry store). */
  getSession?: (tenantId: string, domain: string) => Promise<StorageState | null>;
  /** Secret Manager lookup seam (defaults to `loadSession`). Throws
   *  `SessionUnavailableError` when the secret is genuinely absent. */
  loadSecretSession?: (domain: string) => Promise<StorageState>;
  /** Loud-but-non-fatal logger (defaults to console.error). */
  onError?: (msg: string) => void;
}

export async function resolveAuthedSession(
  opts: ResolveAuthedSessionOptions,
): Promise<ResolvedSession> {
  if (isLinkedInDomain(opts.domain)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  const {
    domain,
    tenantId,
    hasDb,
    gcpProject,
    env = process.env,
    getSession = dbGetSession,
    onError = (msg: string) => console.error(msg),
  } = opts;
  const loadSecretSession =
    opts.loadSecretSession ?? ((d: string) => smLoadSession(env, d) as Promise<StorageState>);

  // 1) DB-first — the encrypted per-tenant store that `auth_save` writes.
  if (hasDb) {
    try {
      const state = await getSession(tenantId, domain);
      if (state) return { storageState: state, source: "db" };
    } catch (err) {
      // The DB being unreachable must not fail a crawl Secret Manager could still
      // serve — log loud and fall through rather than propagate.
      onError(
        `hypercrawl: DB session lookup failed for ${domain} (tenant ${tenantId}): ${
          (err as Error).message
        }`,
      );
    }
  }

  // 2) Secret Manager fallback — legacy GCP deploys.
  if (gcpProject) {
    try {
      const state = await loadSecretSession(domain);
      return { storageState: state, source: "secret" };
    } catch (err) {
      if (err instanceof SessionUnavailableError) {
        onError(`hypercrawl: no session for ${domain}, falling back to unauthed fetch`);
        return { source: "none" };
      }
      // A real misconfig (permission/transport) fails loud.
      throw err;
    }
  }

  // 3) No authed session anywhere.
  return { source: "none" };
}
