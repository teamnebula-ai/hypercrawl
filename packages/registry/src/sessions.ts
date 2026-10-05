/**
 * Encrypted per-tenant session store.
 *
 * A "session" is a Playwright storageState (cookies + origins) captured for an
 * authenticated domain. It is persisted ENCRYPTED at rest — AES-256-GCM with a
 * key supplied out-of-band via SESSION_ENC_KEY — one row per (tenant_id, domain).
 *
 * On-disk layout of sessions.storage_state_encrypted (a bytea / Buffer):
 *
 *   [ 12-byte IV ][ 16-byte GCM auth tag ][ ciphertext … ]
 *
 * The plaintext is the JSON-serialized StorageState. The encryption key never
 * touches the database — RLS additionally REVOKEs the app role's read of this
 * column, so even within a tenant the ciphertext is service-role-only.
 *
 * Backed by @hypercrawl/db's SERVICE client (BYPASSRLS); tenant isolation is
 * enforced in code by filtering tenant_id explicitly.
 */

import { normalizeHost, sessionDomainCandidates } from "./session-domains.js";
import { and, eq } from "drizzle-orm";
import { getDb, sessions, type Db } from "@hypercrawl/db";
import { encryptJson, decryptJson } from "./crypto.js";

/** Structural Playwright storageState — defined locally so the registry never
 *  depends on cli/core for the session shape. */
export interface StorageState {
  cookies: unknown[];
  origins: unknown[];
}

export class SessionStore {
  private _db: Db | undefined;

  /**
   * @param db Service-role drizzle client (BYPASSRLS). When omitted, the lazy
   *   service client (getDb()) is resolved on FIRST METHOD CALL — never at
   *   construction. Tests inject a client bound to an ephemeral Postgres.
   */
  constructor(db?: Db) {
    this._db = db;
  }

  private get db(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  /** Read + decrypt the session for (tenant, domain); null when none stored. */
  async getSession(tenantId: string, domain: string): Promise<StorageState | null> {
    // Exact host first, then each parent. An exact-only match meant a session
    // captured for `linkedin.com` did not serve `www.linkedin.com`: the lookup
    // returned null, the context opened unauthenticated, and the run ended on
    // an authwall with nothing logged — indistinguishable from an expired
    // login, so the obvious fix (re-capture) did not help.
    for (const candidate of sessionDomainCandidates(domain)) {
      const rows = await this.db
        .select({ blob: sessions.storageStateEncrypted })
        .from(sessions)
        .where(and(eq(sessions.tenantId, tenantId), eq(sessions.domain, candidate)))
        .limit(1);
      const row = rows[0];
      if (!row) continue;
      return decryptJson<StorageState>(row.blob);
    }
    return null;
  }

  /**
   * List stored sessions for a tenant (metadata only — never the ciphertext).
   * Ordered by domain for a stable listing.
   */
  async listSessions(tenantId: string): Promise<Array<{ domain: string; updatedAt: Date }>> {
    const rows = await this.db
      .select({ domain: sessions.domain, updatedAt: sessions.updatedAt })
      .from(sessions)
      .where(eq(sessions.tenantId, tenantId))
      .orderBy(sessions.domain);
    return rows;
  }

  /**
   * Delete the session saved for exactly (tenant, domain). No parent walk: a
   * delete names one row. Returns rows deleted, 0 when there was none.
   */
  async deleteSession(tenantId: string, domain: string): Promise<number> {
    const rows = await this.db
      .delete(sessions)
      .where(and(eq(sessions.tenantId, tenantId), eq(sessions.domain, normalizeHost(domain))))
      .returning({ domain: sessions.domain });
    return rows.length;
  }

  /** Encrypt + upsert the session for (tenant, domain). */
  async putSession(
    tenantId: string,
    domain: string,
    state: StorageState,
    createdBy?: string,
  ): Promise<void> {
    const blob = encryptJson(state);
    // Store under the normalized host so the lookup candidate walk (which
    // normalizes first) can always find what was saved — "WWW.X.com" or a
    // host:port must not create an unreachable row.
    await this.db
      .insert(sessions)
      .values({
        tenantId,
        domain: normalizeHost(domain),
        storageStateEncrypted: blob,
        ...(createdBy ? { createdBy } : {}),
      })
      .onConflictDoUpdate({
        target: [sessions.tenantId, sessions.domain],
        set: {
          storageStateEncrypted: blob,
          updatedAt: new Date(),
          ...(createdBy ? { createdBy } : {}),
        },
      });
  }
}

/** Module-level convenience wrappers over a default-wired SessionStore. */
const _defaultStore = (): SessionStore => new SessionStore();

export function getSession(tenantId: string, domain: string): Promise<StorageState | null> {
  return _defaultStore().getSession(tenantId, domain);
}

export function putSession(
  tenantId: string,
  domain: string,
  state: StorageState,
  createdBy?: string,
): Promise<void> {
  return _defaultStore().putSession(tenantId, domain, state, createdBy);
}

export function listSessions(tenantId: string): Promise<Array<{ domain: string; updatedAt: Date }>> {
  return _defaultStore().listSessions(tenantId);
}

export function deleteSession(tenantId: string, domain: string): Promise<number> {
  return _defaultStore().deleteSession(tenantId, domain);
}
