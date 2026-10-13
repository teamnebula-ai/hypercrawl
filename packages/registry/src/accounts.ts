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
 * Backed by @hypercrawl/db's SERVICE client (BYPASSRLS); tenant isolation is
 * enforced in code by filtering tenant_id explicitly, exactly like sessions.ts.
 */

import { and, eq, isNull } from "drizzle-orm";
import { getDb, platformAccounts, type Db, type PlatformAccountRow } from "@hypercrawl/db";
import { encryptJson, decryptJson } from "./crypto.js";
import { decryptProxyUrl, encryptProxyUrl, ensureProxyUrlsEncrypted } from "./account-proxy-secret.js";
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
export function rowToMeta(row: PlatformAccountRow): AccountMeta {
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
  private get db(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  /**
   * Selection metadata for a platform's POOLED accounts (no ciphertext read).
   * An account enrolled for one external org (external_org_id set) is that
   * org's own login, so the shared pool never selects it.
   */
  async listMeta(tenantId: string, platform: string): Promise<AccountMeta[]> {
    await ensureProxyUrlsEncrypted(this.db);
    const rows = await this.db
      .select()
      .from(platformAccounts)
      .where(and(
        eq(platformAccounts.tenantId, tenantId),
        eq(platformAccounts.platform, platform),
        isNull(platformAccounts.externalOrgId),
      ));
    return rows.map(rowToMeta);
  }

  /** Selection metadata for ALL of a tenant's accounts, every platform (no ciphertext). */
  async listAllMeta(tenantId: string): Promise<AccountMeta[]> {
    await ensureProxyUrlsEncrypted(this.db);
    const rows = await this.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.tenantId, tenantId));
    return rows.map(rowToMeta);
  }

  /** Decrypt the storageState for one account; null when absent. */
  async getState(tenantId: string, id: string): Promise<StorageState | null> {
    const rows = await this.db
      .select({ blob: platformAccounts.storageStateEncrypted })
      .from(platformAccounts)
      .where(and(eq(platformAccounts.tenantId, tenantId), eq(platformAccounts.id, id)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return decryptJson<StorageState>(row.blob);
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
    const blob = encryptJson(input.storageState);
    await this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(platformAccounts)
        .values({
          tenantId: input.tenantId,
          platform: input.platform,
          label: input.label,
          storageStateEncrypted: blob,
          ...(input.health !== undefined ? { health: input.health } : {}),
        })
        .onConflictDoUpdate({
          target: [platformAccounts.tenantId, platformAccounts.platform, platformAccounts.label],
          set: {
            storageStateEncrypted: blob,
            updatedAt: new Date(),
            ...(input.health !== undefined ? { health: input.health } : {}),
          },
        })
        .returning({ id: platformAccounts.id });
      if (input.proxyUrl === undefined || !row) return;
      await tx
        .update(platformAccounts)
        .set({ proxyUrlEncrypted: encryptProxyUrl(input.tenantId, row.id, input.proxyUrl), proxyUrl: null })
        .where(and(eq(platformAccounts.tenantId, input.tenantId), eq(platformAccounts.id, row.id)));
    });
  }

  /** Retire an account by (tenant, platform, label). Returns how many rows went. */
  async deleteAccount(tenantId: string, platform: string, label: string): Promise<number> {
    const rows = await this.db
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
  }

  /** Apply a pool transition (markOk / markCooling / markBanned) to one account. */
  async markHealth(tenantId: string, id: string, patch: AccountHealthPatch): Promise<void> {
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
    await this.db
      .update(platformAccounts)
      .set(set)
      .where(and(eq(platformAccounts.tenantId, tenantId), eq(platformAccounts.id, id)));
  }
}
