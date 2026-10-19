/**
 * Accounts that act for ONE external org (a HyperScale organization), enrolled
 * through /v1/instagram/accounts. They live in `platform_accounts` with
 * `external_org_id` set, which keeps them out of the shared pool (see
 * AccountStore.listMeta). Every read and write names the tenant AND the row id.
 *
 * The storageState is encrypted with the row id as AES-GCM additional data, so
 * a blob copied onto another row does not decrypt there. The id is generated
 * here, before the insert, so the very first blob is already bound to it. The
 * pinned exit carries the proxy password, so it is encrypted too, bound to the
 * tenant and the row id (account-proxy-secret.ts).
 */

import { randomUUID } from "node:crypto";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { getDb, platformAccounts, type Db, type PlatformAccountRow } from "@hypercrawl/db";
import { decryptJson, encryptJson } from "./crypto.js";
import { decryptProxyUrl, encryptProxyUrl, ensureProxyUrlsEncrypted } from "./account-proxy-secret.js";
import type { StorageState } from "./sessions.js";
import type { AccountHealth } from "./accounts.js";

export interface OrgAccount {
  id: string;
  platform: string;
  label: string;
  externalOrgId: string;
  health: AccountHealth;
  proxyUrl?: string;
  platformUserId?: string;
  platformUsername?: string;
  /** country / region / city the sticky exit was filled with; absent for a fixed exit. */
  proxyGeo?: Record<string, string>;
  lastOkAt?: number;
  cooldownUntil?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toOrgAccount(row: PlatformAccountRow): OrgAccount {
  return {
    id: row.id,
    platform: row.platform,
    label: row.label,
    externalOrgId: row.externalOrgId ?? "",
    health: row.health as AccountHealth,
    ...(row.proxyUrlEncrypted ? { proxyUrl: decryptProxyUrl(row.tenantId, row.id, row.proxyUrlEncrypted) } : {}),
    ...(row.platformUserId ? { platformUserId: row.platformUserId } : {}),
    ...(row.platformUsername ? { platformUsername: row.platformUsername } : {}),
    ...(row.proxyGeo ? { proxyGeo: row.proxyGeo } : {}),
    ...(row.lastOkAt ? { lastOkAt: row.lastOkAt.getTime() } : {}),
    ...(row.cooldownUntil ? { cooldownUntil: row.cooldownUntil.getTime() } : {}),
  };
}

export class OrgAccountStore {
  constructor(private _db?: Db) {}
  private get db(): Db {
    return (this._db ??= getDb());
  }

  /**
   * Create the account with an empty, unverified session pinned to `proxyUrl`.
   * Enrolling the same (tenant, platform, label) again returns the existing row.
   */
  async enroll(input: {
    tenantId: string; platform: string; label: string; externalOrgId: string; proxyUrl: string;
    proxyGeo?: Record<string, string> | null;
  }): Promise<OrgAccount> {
    await ensureProxyUrlsEncrypted(this.db);
    const id = randomUUID();
    const inserted = await this.db
      .insert(platformAccounts)
      .values({
        id,
        tenantId: input.tenantId,
        platform: input.platform,
        label: input.label,
        externalOrgId: input.externalOrgId,
        proxyUrlEncrypted: encryptProxyUrl(input.tenantId, id, input.proxyUrl),
        proxyGeo: input.proxyGeo ?? null,
        storageStateEncrypted: encryptJson({ cookies: [], origins: [] }, id),
        health: "unverified",
      })
      .onConflictDoNothing()
      .returning();
    const row = inserted[0] ?? (await this.db.select().from(platformAccounts).where(and(
      eq(platformAccounts.tenantId, input.tenantId),
      eq(platformAccounts.platform, input.platform),
      eq(platformAccounts.label, input.label),
    )))[0];
    if (!row || row.externalOrgId !== input.externalOrgId) {
      throw new Error(`label '${input.label}' already belongs to an account that is not this org's`);
    }
    return toOrgAccount(row);
  }

  /** The tenant's org-dedicated account with this id, or null. */
  async get(tenantId: string, id: string): Promise<OrgAccount | null> {
    if (!UUID.test(id)) return null;
    await ensureProxyUrlsEncrypted(this.db);
    const rows = await this.db.select().from(platformAccounts)
      .where(and(eq(platformAccounts.tenantId, tenantId), eq(platformAccounts.id, id)));
    const row = rows[0];
    return row?.externalOrgId ? toOrgAccount(row) : null;
  }

  /** Only this tenant's org-dedicated row with this id. */
  private owned(tenantId: string, id: string) {
    return and(eq(platformAccounts.tenantId, tenantId), eq(platformAccounts.id, id), isNotNull(platformAccounts.externalOrgId));
  }

  /** Decrypt the session, bound to this row id; null when the row is not this tenant's. */
  async getSession(tenantId: string, id: string): Promise<StorageState | null> {
    if (!UUID.test(id)) return null;
    const rows = await this.db.select({ blob: platformAccounts.storageStateEncrypted })
      .from(platformAccounts).where(this.owned(tenantId, id));
    return rows[0] ? decryptJson<StorageState>(rows[0].blob, id) : null;
  }

  /** Store a freshly logged-in session; it stays unverified until verify runs. */
  async saveSession(tenantId: string, id: string, state: StorageState): Promise<number> {
    if (!UUID.test(id)) return 0;
    const rows = await this.db.update(platformAccounts)
      .set({ storageStateEncrypted: encryptJson(state, id), health: "unverified", updatedAt: new Date() })
      .where(this.owned(tenantId, id)).returning({ id: platformAccounts.id });
    return rows.length;
  }

  /**
   * Replace the session with the browser's refreshed cookie jar after a use.
   * Instagram rotates cookies as it is used, so a jar that is never written back
   * goes stale. Health is left alone.
   */
  async refreshSession(tenantId: string, id: string, state: StorageState): Promise<number> {
    if (!UUID.test(id)) return 0;
    const rows = await this.db.update(platformAccounts)
      .set({ storageStateEncrypted: encryptJson(state, id), updatedAt: new Date() })
      .where(this.owned(tenantId, id)).returning({ id: platformAccounts.id });
    return rows.length;
  }

  /** Write a verify outcome: healthy now, or cooling for `cooldownMs`. */
  async markVerified(tenantId: string, id: string, v: {
    ok: boolean; now: number; cooldownMs: number; platformUserId?: string; platformUsername?: string;
  }): Promise<void> {
    await this.db.update(platformAccounts).set({
      health: v.ok ? "healthy" : "cooling",
      updatedAt: new Date(v.now),
      ...(v.ok ? { lastOkAt: new Date(v.now), cooldownUntil: null } : { cooldownUntil: new Date(v.now + v.cooldownMs) }),
      ...(v.platformUserId ? { platformUserId: v.platformUserId } : {}),
      ...(v.platformUsername ? { platformUsername: v.platformUsername } : {}),
    }).where(this.owned(tenantId, id));
  }

  /** A login wall on a live read: the customer must log in again. */
  async markLoginRequired(tenantId: string, id: string): Promise<void> {
    await this.db.update(platformAccounts).set({ health: "unverified", updatedAt: new Date() }).where(this.owned(tenantId, id));
  }

  /**
   * Run `fn` holding a transaction-scoped Postgres advisory lock on `key`, so
   * two server processes cannot drive one account at once. Returns busy at
   * once instead of queueing behind the holder.
   */
  async withLock<T>(key: string, fn: () => Promise<T>): Promise<{ busy: true } | { busy: false; value: T }> {
    return this.db.transaction(async (tx) => {
      const res = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as ok`);
      if (!(res.rows[0] as { ok: boolean } | undefined)?.ok) return { busy: true as const };
      return { busy: false as const, value: await fn() };
    });
  }

  /** Delete the row: wipes the session and frees its exit. Returns rows removed. */
  async remove(tenantId: string, id: string): Promise<number> {
    if (!(await this.get(tenantId, id))) return 0;
    const rows = await this.db.delete(platformAccounts)
      .where(and(eq(platformAccounts.tenantId, tenantId), eq(platformAccounts.id, id)))
      .returning({ id: platformAccounts.id });
    return rows.length;
  }
}
