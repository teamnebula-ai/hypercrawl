/**
 * Encrypted per-tenant store for the native account pool (`platform_accounts`).
 *
 * Split of concerns mirrors how the pool is actually used:
 *  - `listMeta` returns METADATA ONLY (health / ban / cooldown / sticky proxy)
 *    because the pure `AccountPool` selects on metadata alone. The sticky
 *    proxy is decrypted here (account-proxy-secret.ts); storageState is not.
 *  - `getState` decrypts the storageState for the ONE selected account.
 *
 * `AccountMeta` is defined here (not imported from @hypercrawl/platforms) so the
 * registry does not depend on the platforms package. It is structurally the
 * `PoolAccount` the pool selects over — the wiring layer passes it straight in.
 *
 * Runs as the RLS-bound app role inside withTenantContext unless a client is
 * injected (tenant-db.ts); queries also filter tenant_id explicitly. The
 * storageState is a crypto.ts v2 blob bound to the tenant and row id.
 */

import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { platformAccounts, type Db } from "@hypercrawl/db";
import { openJson, sealJson } from "./crypto.js";
import {
  accountColumns, accountStateBinding, accountStateLegacyAad, decryptProxyUrl, encryptProxyUrl,
  ensureProxyUrlsEncrypted, type AccountRow,
} from "./account-proxy-secret.js";
import { inTenant, serviceDb } from "./tenant-db.js";
import type { StorageState } from "./sessions.js";

export type AccountHealth = "healthy" | "cooling" | "banned" | "unverified";

/** Selection-facing metadata (no storageState). Structurally the pool's PoolAccount. */
export interface AccountMeta {
  id: string;
  platform: string;
  label: string;
  proxyUrl?: string;
  health: AccountHealth;
  banCount: number;
  /** epoch ms; undefined = never used. */
  lastOkAt?: number;
  /** epoch ms; undefined = not cooling. */
  cooldownUntil?: number;
  /** True for an account that acts for one external org only; never pooled. */
  dedicated?: true;
}

/** Patch applied by pool transitions. `null` clears a timestamp column. */
export interface AccountHealthPatch {
  health?: AccountHealth;
  banCount?: number;
  lastOkAt?: number | null;
  cooldownUntil?: number | null;
}

/**
 * Pure row → metadata mapping (Postgres `timestamptz` → epoch ms). Exported for
 * direct unit testing without a database. The exit comes only from the
 * encrypted column; the legacy plaintext `proxy_url` is never read here.
 */
export function rowToMeta(row: AccountRow): AccountMeta {
  return {
    id: row.id,
    platform: row.platform,
    label: row.label,
    ...(row.proxyUrlEncrypted != null
      ? { proxyUrl: decryptProxyUrl(row.tenantId, row.id, row.proxyUrlEncrypted) }
      : {}),
    health: row.health as AccountHealth,
    banCount: row.banCount,
    ...(row.lastOkAt != null ? { lastOkAt: row.lastOkAt.getTime() } : {}),
    ...(row.cooldownUntil != null ? { cooldownUntil: row.cooldownUntil.getTime() } : {}),
    ...(row.externalOrgId != null ? { dedicated: true as const } : {}),
  };
}

export class AccountStore {
  private _db: Db | undefined;
  constructor(db?: Db) {
    this._db = db;
  }
  private scope<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
    return inTenant(this._db, tenantId, fn);
  }

  /**
   * Selection metadata for a platform's POOLED accounts (no ciphertext read).
   * An account enrolled for one external org (external_org_id set) is that
   * org's own login, so the shared pool never selects it.
   */
  async listMeta(tenantId: string, platform: string): Promise<AccountMeta[]> {
    return this.scope(tenantId, async (db) => {
      await ensureProxyUrlsEncrypted(serviceDb(this._db));
      const rows = await db
        .select(accountColumns)
        .from(platformAccounts)
        .where(and(
          eq(platformAccounts.tenantId, tenantId),
          eq(platformAccounts.platform, platform),
          isNull(platformAccounts.externalOrgId),
        ));
      return rows.map(rowToMeta);
    });
  }

  /** Selection metadata for ALL of a tenant's accounts, every platform (no ciphertext). */
  async listAllMeta(tenantId: string): Promise<AccountMeta[]> {
    return this.scope(tenantId, async (db) => {
      await ensureProxyUrlsEncrypted(serviceDb(this._db));
      const rows = await db
        .select(accountColumns)
        .from(platformAccounts)
        .where(eq(platformAccounts.tenantId, tenantId));
      return rows.map(rowToMeta);
    });
  }

  /** Decrypt the storageState for one account; null when absent. */
  async getState(tenantId: string, id: string): Promise<StorageState | null> {
    return this.scope(tenantId, async (db) => {
      const rows = await db
        .select({ blob: platformAccounts.storageStateEncrypted })
        .from(platformAccounts)
        .where(and(eq(platformAccounts.tenantId, tenantId), eq(platformAccounts.id, id)))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      return openJson<StorageState>(row.blob, accountStateBinding(tenantId, id), accountStateLegacyAad(id));
    });
  }

  /**
   * Encrypt + upsert an account keyed by (tenant, platform, label). The exit is
   * bound to the row id, which an upsert only knows afterwards, so it is written
   * by a second UPDATE in the same transaction.
   */
  async put(input: {
    tenantId: string;
    platform: string;
    label: string;
    storageState: StorageState;
    proxyUrl?: string;
    health?: AccountHealth;
  }): Promise<void> {
    return this.scope(input.tenantId, async (db) => {
      const { tenantId, platform, label } = input;
      const natural = and(
        eq(platformAccounts.tenantId, tenantId), eq(platformAccounts.platform, platform), eq(platformAccounts.label, label));
      await db.transaction(async (tx) => {
        // The blob is sealed to the row id, so learn (or choose) the id first.
        let id: string | undefined;
        for (let attempt = 0; attempt < 2 && !id; attempt += 1) {
          const [existing] = await tx.select({ id: platformAccounts.id }).from(platformAccounts).where(natural).for("update");
          if (existing) {
            await tx.update(platformAccounts).set({
              storageStateEncrypted: sealJson(input.storageState, accountStateBinding(tenantId, existing.id)),
              updatedAt: new Date(),
              ...(input.health !== undefined ? { health: input.health } : {}),
            }).where(and(eq(platformAccounts.tenantId, tenantId), eq(platformAccounts.id, existing.id)));
            id = existing.id;
            break;
          }
          const fresh = randomUUID();
          const [inserted] = await tx.insert(platformAccounts).values({
            id: fresh, tenantId, platform, label,
            storageStateEncrypted: sealJson(input.storageState, accountStateBinding(tenantId, fresh)),
            ...(input.health !== undefined ? { health: input.health } : {}),
          }).onConflictDoNothing().returning({ id: platformAccounts.id });
          id = inserted?.id; // undefined: a concurrent insert won; loop re-reads it
        }
        if (!id) throw new Error(`account ${platform}/${label} could not be saved`);
        if (input.proxyUrl === undefined) return;
        await tx
          .update(platformAccounts)
          .set({ proxyUrlEncrypted: encryptProxyUrl(tenantId, id, input.proxyUrl), proxyUrl: null })
          .where(and(eq(platformAccounts.tenantId, tenantId), eq(platformAccounts.id, id)));
      });
    });
  }

  /** Retire an account by (tenant, platform, label). Returns how many rows went. */
  async deleteAccount(tenantId: string, platform: string, label: string): Promise<number> {
    return this.scope(tenantId, async (db) => {
      const rows = await db
        .delete(platformAccounts)
        .where(
          and(
            eq(platformAccounts.tenantId, tenantId),
            eq(platformAccounts.platform, platform),
            eq(platformAccounts.label, label),
          ),
        )
        .returning({ id: platformAccounts.id });
      return rows.length;
    });
  }

  /** Apply a pool transition (markOk / markCooling / markBanned) to one account. */
  async markHealth(tenantId: string, id: string, patch: AccountHealthPatch): Promise<void> {
    return this.scope(tenantId, async (db) => {
      const set: Partial<typeof platformAccounts.$inferInsert> & { updatedAt: Date } = {
        updatedAt: new Date(),
        ...(patch.health !== undefined ? { health: patch.health } : {}),
        ...(patch.banCount !== undefined ? { banCount: patch.banCount } : {}),
        ...(patch.lastOkAt !== undefined
          ? { lastOkAt: patch.lastOkAt === null ? null : new Date(patch.lastOkAt) }
          : {}),
        ...(patch.cooldownUntil !== undefined
          ? { cooldownUntil: patch.cooldownUntil === null ? null : new Date(patch.cooldownUntil) }
          : {}),
      };
      await db
        .update(platformAccounts)
        .set(set)
        .where(and(eq(platformAccounts.tenantId, tenantId), eq(platformAccounts.id, id)));
    });
  }
}
