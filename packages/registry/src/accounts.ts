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
import type { SQL } from "drizzle-orm";
import { and, eq, isNull, sql } from "@hypercrawl/db/orm";
import { accountLeases, platformAccounts, type Db } from "@hypercrawl/db";
import { openJson, sealJson } from "./crypto.js";
import {
  accountColumns, accountStateBinding, accountStateLegacyAad, decryptProxyUrl, encryptProxyUrl,
  ensureProxyUrlsEncrypted, type AccountRow,
} from "./account-proxy-secret.js";
import { inTenant, serviceDb } from "./tenant-db.js";
import type { StorageState } from "./sessions.js";
import {
  AccountLeaseStore, clearReauth, type AccountLease, type LeaseAcquireResult, type LeaseOutcome, type LeaseRequest,
} from "./account-leases.js";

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
  // ---- lease + health state (account_leases; absent until first leased). Read-only.
  /** The current holder's lease runs until this epoch ms (absent or past = free). */
  leaseExpiresAt?: number;
  /** What the current holder is doing (capture, verify, browse...). */
  leasePurpose?: string;
  /** Last hand-out (epoch ms), the pool's LRU key. */
  lastLeasedAt?: number;
  /** Consecutive detected blocks; drives the exponential cooldown. */
  strikes?: number;
  /** A login wall was seen: needs a new login before the pool uses it. */
  reauthRequired?: boolean;
  hourWindowStart?: number;
  hourCount?: number;
  dayWindowStart?: number;
  dayCount?: number;
}

/** The account_leases columns joined onto account listings. */
const leaseColumns = {
  leaseExpiresAt: accountLeases.leaseExpiresAt,
  leasePurpose: accountLeases.purpose,
  lastLeasedAt: accountLeases.lastLeasedAt,
  strikes: accountLeases.strikes,
  reauthRequired: accountLeases.reauthRequired,
  hourWindowStart: accountLeases.hourWindowStart,
  hourCount: accountLeases.hourCount,
  dayWindowStart: accountLeases.dayWindowStart,
  dayCount: accountLeases.dayCount,
};
type LeaseCols = {
  leaseExpiresAt: Date | null; leasePurpose: string | null; lastLeasedAt: Date | null; strikes: number | null;
  reauthRequired: boolean | null; hourWindowStart: Date | null; hourCount: number | null;
  dayWindowStart: Date | null; dayCount: number | null;
};

/** Lease fields for a listing row; nothing at all when the account was never leased. */
export function leaseFields(l: Partial<LeaseCols>): Partial<AccountMeta> {
  const t = (d: Date | null | undefined) => (d ? d.getTime() : undefined);
  const out: Partial<AccountMeta> = {};
  const live = t(l.leaseExpiresAt);
  if (live !== undefined) out.leaseExpiresAt = live;
  if (live !== undefined && l.leasePurpose) out.leasePurpose = l.leasePurpose;
  if (l.lastLeasedAt) out.lastLeasedAt = t(l.lastLeasedAt)!;
  if (l.strikes) out.strikes = l.strikes;
  if (l.reauthRequired) out.reauthRequired = true;
  if (l.hourWindowStart) { out.hourWindowStart = t(l.hourWindowStart)!; out.hourCount = l.hourCount ?? 0; }
  if (l.dayWindowStart) { out.dayWindowStart = t(l.dayWindowStart)!; out.dayCount = l.dayCount ?? 0; }
  return out;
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

/** `now() + ms` on the database clock, for timestamp columns. */
export function dbClockIn(ms: number): SQL<Date> {
  return sql<Date>`now() + make_interval(secs => ${ms / 1000}::double precision)`;
}

export class AccountStore {
  private _db: Db | undefined;
  constructor(db?: Db) {
    this._db = db;
  }
  private scope<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
    return inTenant(this._db, tenantId, fn);
  }
  private _leases: AccountLeaseStore | undefined;
  private get leases(): AccountLeaseStore {
    return (this._leases ??= new AccountLeaseStore(this._db));
  }

  /** Hold an account (pool pick or one named account) until release or TTL expiry. */
  acquireLease(req: LeaseRequest): Promise<LeaseAcquireResult> {
    return this.leases.acquireLease(req);
  }
  heartbeatLease(lease: AccountLease, ttlMs: number, now: number): Promise<boolean> {
    return this.leases.heartbeatLease(lease, ttlMs, now);
  }
  releaseLease(lease: AccountLease, outcome: LeaseOutcome, now: number): Promise<void> {
    return this.leases.releaseLease(lease, outcome, now);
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
        .select({ ...accountColumns, ...leaseColumns })
        .from(platformAccounts)
        .leftJoin(accountLeases, eq(accountLeases.accountId, platformAccounts.id))
        .where(and(
          eq(platformAccounts.tenantId, tenantId),
          eq(platformAccounts.platform, platform),
          isNull(platformAccounts.externalOrgId),
        ));
      return rows.map((r) => ({ ...rowToMeta(r), ...leaseFields(r) }));
    });
  }

  /** Selection metadata for ALL of a tenant's accounts, every platform (no ciphertext). */
  async listAllMeta(tenantId: string): Promise<AccountMeta[]> {
    return this.scope(tenantId, async (db) => {
      await ensureProxyUrlsEncrypted(serviceDb(this._db));
      const rows = await db
        .select({ ...accountColumns, ...leaseColumns })
        .from(platformAccounts)
        .leftJoin(accountLeases, eq(accountLeases.accountId, platformAccounts.id))
        .where(eq(platformAccounts.tenantId, tenantId));
      return rows.map((r) => ({ ...rowToMeta(r), ...leaseFields(r) }));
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
        // A freshly saved session is a new login: lift any re-auth flag.
        await clearReauth(tx as unknown as Db, tenantId, id);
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
      const set: { [K in keyof typeof platformAccounts.$inferInsert]?: (typeof platformAccounts.$inferInsert)[K] | SQL } & { updatedAt: Date } = {
        updatedAt: new Date(),
        ...(patch.health !== undefined ? { health: patch.health } : {}),
        ...(patch.banCount !== undefined ? { banCount: patch.banCount } : {}),
        ...(patch.lastOkAt !== undefined
          ? { lastOkAt: patch.lastOkAt === null ? null : new Date(patch.lastOkAt) }
          : {}),
        // The cooldown is rebased onto the database clock: its LENGTH comes from the
        // caller's clock (cooldownUntil - this host's now), its end from now(), so a
        // writer whose clock is off by minutes still cools the account for the full span.
        ...(patch.cooldownUntil !== undefined
          ? { cooldownUntil: patch.cooldownUntil === null ? null : dbClockIn(patch.cooldownUntil - Date.now()) }
          : {}),
      };
      await db
        .update(platformAccounts)
        .set(set)
        .where(and(eq(platformAccounts.tenantId, tenantId), eq(platformAccounts.id, id)));
    });
  }
}
