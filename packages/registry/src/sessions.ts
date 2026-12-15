/**
 * Encrypted per-tenant session store.
 *
 * A "session" is a Playwright storageState (cookies + origins) captured for an
 * authenticated domain. It is persisted ENCRYPTED at rest — AES-256-GCM with a
 * key supplied out-of-band via SESSION_ENC_KEY — one row per (tenant_id, domain,
 * account), so several people's logins for one site are kept side by side.
 *
 * sessions.storage_state_encrypted is a crypto.ts v2 blob (keyring, key id
 * prefix) whose AAD binds it to the tenant and the row's natural key
 * (domain + account); legacy v1 blobs (no AAD) still decrypt and are upgraded by
 * the re-encrypt script. The plaintext is the JSON-serialized StorageState.
 *
 * Runs as the RLS-bound app role inside withTenantContext unless a client is
 * injected (tenant-db.ts); queries also filter tenant_id explicitly.
 */

import { canonicalSessionDomain, normalizeHost, sessionDomainCandidates } from "./session-domains.js";
import { sessionAccount } from "./session-accounts.js";
import { and, desc, eq, sql } from "@hypercrawl/db/orm";
import { sessions, type Db } from "@hypercrawl/db";
import { openJson, sealJson } from "./crypto.js";
import { inTenant } from "./tenant-db.js";

/** AEAD binding for one saved login: tenant + (domain, account), the row's unique key. */
export const sessionBinding = (tenantId: string, domain: string, account: string) =>
  ({ purpose: "sessions.storage_state", tenantId, recordId: JSON.stringify([domain, account]) });
/** v1 session blobs were written without AAD. */
export const SESSION_LEGACY_AAD = [undefined];
import type { StorageState } from "@hypercrawl/shared";

export type { StorageState };

export interface SessionMeta {
  domain: string;
  /** The site's user id for this login, or "" for sites without an account rule. */
  account: string;
  updatedAt: Date;
  /** When a crawl with this login last hit the login page; null if it never has. */
  failedAt: Date | null;
  /** When this login was seeded into a persistent server browser profile; null if never. */
  profileSeededAt: Date | null;
}

export interface SavedSession extends SessionMeta {
  state: StorageState;
}

export class SessionStore {
  private _db: Db | undefined;

  /** @param db Optional client used as-is; omitted -> per-call withTenantContext. */
  constructor(db?: Db) {
    this._db = db;
  }

  private scope<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
    return inTenant(this._db, tenantId, fn);
  }

  /**
   * Every login saved for the best-matching domain, best first: logins that have
   * not hit a login wall, newest first, then the failed ones. Exact host first,
   * then each parent. An exact-only match meant a session captured for
   * `linkedin.com` did not serve `www.linkedin.com`: the lookup returned null,
   * the context opened unauthenticated, and the run ended on an authwall with
   * nothing logged.
   */
  async getSessions(tenantId: string, domain: string): Promise<SavedSession[]> {
    return this.scope(tenantId, async (db) => {
      for (const candidate of sessionDomainCandidates(domain)) {
        const rows = await db
          .select({
            domain: sessions.domain,
            account: sessions.account,
            blob: sessions.storageStateEncrypted,
            updatedAt: sessions.updatedAt,
            failedAt: sessions.failedAt,
            profileSeededAt: sessions.profileSeededAt,
          })
          .from(sessions)
          .where(and(eq(sessions.tenantId, tenantId), eq(sessions.domain, candidate)))
          .orderBy(sql`${sessions.failedAt} asc nulls first`, desc(sessions.updatedAt));
        if (rows.length === 0) continue;
        const out: SavedSession[] = [];
        for (const { blob, ...meta } of rows) {
          try {
            out.push({ ...meta, state: openJson<StorageState>(blob, sessionBinding(tenantId, meta.domain, meta.account), SESSION_LEGACY_AAD) });
          } catch {
            // One corrupt ciphertext must not blank sibling accounts for this domain.
          }
        }
        if (out.length > 0) return out;
      }
      return [];
    });
  }

  /** The best login for (tenant, domain), or null when none is stored. */
  async getSession(tenantId: string, domain: string): Promise<StorageState | null> {
    return (await this.getSessions(tenantId, domain))[0]?.state ?? null;
  }

  /**
   * List stored sessions for a tenant (metadata only, never the ciphertext),
   * one entry per saved account. Ordered by domain, then newest first.
   */
  async listSessions(tenantId: string): Promise<SessionMeta[]> {
    return this.scope(tenantId, async (db) => {
      return db
        .select({
          domain: sessions.domain,
          account: sessions.account,
          updatedAt: sessions.updatedAt,
          failedAt: sessions.failedAt,
          profileSeededAt: sessions.profileSeededAt,
        })
        .from(sessions)
        .where(eq(sessions.tenantId, tenantId))
        .orderBy(sessions.domain, desc(sessions.updatedAt));
    });
  }

  /**
   * Note that a crawl with this login landed on the login page. The cookies
   * stay; lookups try this login after every working one. Returns rows marked.
   */
  async markSessionFailed(tenantId: string, domain: string, account: string): Promise<number> {
    return this.scope(tenantId, async (db) => {
      const host = canonicalSessionDomain(domain) || normalizeHost(domain);
      const rows = await db
        .update(sessions)
        .set({ failedAt: new Date() })
        .where(
          and(
            eq(sessions.tenantId, tenantId),
            eq(sessions.domain, host),
            eq(sessions.account, account),
          ),
        )
        .returning({ id: sessions.id });
      return rows.length;
    });
  }

  /**
   * Note that this login now also lives in a persistent server browser profile,
   * so crawls open that profile instead of injecting these cookies. Exactly
   * (tenant, domain, account); returns rows marked.
   */
  async markProfileSeeded(tenantId: string, domain: string, account: string): Promise<number> {
    return this.scope(tenantId, async (db) => {
      const host = canonicalSessionDomain(domain) || normalizeHost(domain);
      const rows = await db
        .update(sessions)
        .set({ profileSeededAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(sessions.tenantId, tenantId),
            eq(sessions.domain, host),
            eq(sessions.account, account),
          ),
        )
        .returning({ id: sessions.id });
      return rows.length;
    });
  }

  /**
   * Delete saved sessions for exactly (tenant, domain): one account's when
   * `account` is given, otherwise every account's. No parent walk. Returns
   * rows deleted, 0 when there were none.
   */
  async deleteSession(tenantId: string, domain: string, account?: string): Promise<number> {
    return this.scope(tenantId, async (db) => {
      const host = canonicalSessionDomain(domain) || normalizeHost(domain);
      const where = [eq(sessions.tenantId, tenantId), eq(sessions.domain, host)];
      if (account !== undefined) where.push(eq(sessions.account, account));
      const rows = await db
        .delete(sessions)
        .where(and(...where))
        .returning({ domain: sessions.domain });
      return rows.length;
    });
  }

  /**
   * Encrypt + upsert the login for (tenant, domain, account). A save for one
   * account never touches another account's row, and a fresh save clears the
   * failed mark.
   */
  async putSession(
    tenantId: string,
    domain: string,
    state: StorageState,
    createdBy?: string,
    account = "",
  ): Promise<void> {
    return this.scope(tenantId, async (db) => {
      // Canonical apex write: www.example.com and EXAMPLE.com land on the same
      // row so save/push/serve agree. Legacy www.* rows remain readable via
      // sessionDomainCandidates dual-read.
      const host = canonicalSessionDomain(domain) || normalizeHost(domain);
      const blob = sealJson(state, sessionBinding(tenantId, host, account));
      await db
        .insert(sessions)
        .values({
          tenantId,
          domain: host,
          account,
          storageStateEncrypted: blob,
          // The database clock, at microsecond precision: getSessions orders by this,
          // and two saves in one JavaScript millisecond used to tie in arbitrary order.
          updatedAt: sql`clock_timestamp()`,
          ...(createdBy ? { createdBy } : {}),
        })
        .onConflictDoUpdate({
          target: [sessions.tenantId, sessions.domain, sessions.account],
          set: {
            storageStateEncrypted: blob,
            updatedAt: sql`clock_timestamp()`,
            failedAt: null,
            ...(createdBy ? { createdBy } : {}),
          },
        });
      // A login saved before accounts were tracked sits under account "". Once
      // the same account is saved under its id, that older copy is a duplicate.
      if (account) {
        const legacy = await db
          .select({ id: sessions.id, blob: sessions.storageStateEncrypted })
          .from(sessions)
          .where(and(eq(sessions.tenantId, tenantId), eq(sessions.domain, host), eq(sessions.account, "")));
        for (const row of legacy) {
          const old = sessionAccount(host, openJson<StorageState>(row.blob, sessionBinding(tenantId, host, ""), SESSION_LEGACY_AAD).cookies);
          if (old.known && old.signedIn && old.account === account) {
            await db.delete(sessions).where(eq(sessions.id, row.id));
          }
        }
      }
    });
  }
}

/** Module-level convenience wrappers over a default-wired SessionStore. */
const _defaultStore = (): SessionStore => new SessionStore();

export function getSession(tenantId: string, domain: string): Promise<StorageState | null> {
  return _defaultStore().getSession(tenantId, domain);
}

export function getSessions(tenantId: string, domain: string): Promise<SavedSession[]> {
  return _defaultStore().getSessions(tenantId, domain);
}

export function putSession(
  tenantId: string,
  domain: string,
  state: StorageState,
  createdBy?: string,
  account?: string,
): Promise<void> {
  return _defaultStore().putSession(tenantId, domain, state, createdBy, account);
}

export function listSessions(tenantId: string): Promise<SessionMeta[]> {
  return _defaultStore().listSessions(tenantId);
}

export function markSessionFailed(tenantId: string, domain: string, account: string): Promise<number> {
  return _defaultStore().markSessionFailed(tenantId, domain, account);
}

export function markProfileSeeded(tenantId: string, domain: string, account: string): Promise<number> {
  return _defaultStore().markProfileSeeded(tenantId, domain, account);
}

export function deleteSession(tenantId: string, domain: string, account?: string): Promise<number> {
  return _defaultStore().deleteSession(tenantId, domain, account);
}
