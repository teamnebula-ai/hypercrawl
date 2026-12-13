/**
 * Postgres leases for platform accounts (`account_leases`, one row per account).
 *
 * Acquire runs inside the tenant context (RLS-bound app role) in one
 * transaction:
 *   1. make sure every candidate account has a lease row (INSERT ... ON CONFLICT
 *      DO NOTHING), so the lock below always has a row to take;
 *   2. SELECT the least-recently-used free, healthy, within-budget account
 *      ... FOR UPDATE OF the lease row SKIP LOCKED, so concurrent acquirers never
 *      wait on each other and never pick the same row;
 *   3. UPDATE that row with a new lease id, guarded again on "not held", and
 *      spend one unit of its hourly/daily budget.
 * The lock is on the LEASE row, the row the UPDATE writes, so READ COMMITTED's
 * re-check sees a lease another transaction committed a moment earlier.
 *
 * A crashed holder is reclaimed by expiry alone: a row whose lease_expires_at
 * has passed is free. Heartbeat and release are fenced by the lease id, so a
 * holder that lost its lease cannot extend or free the next holder's.
 *
 * Times are the caller's clock (epoch ms) so tests can move time; servers in
 * one deployment are expected to run NTP-synchronised clocks.
 *
 * The types mirror @hypercrawl/platforms' AccountLeaser structurally; the
 * registry does not depend on the platforms package (see accounts.ts).
 */

import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@hypercrawl/db";
import { inTenant } from "./tenant-db.js";

export interface LeaseBudget { perHour: number; perDay: number }

export interface LeaseRequest {
  tenantId: string;
  platform: string;
  purpose: string;
  holder: string;
  ttlMs: number;
  now: number;
  budget: LeaseBudget;
  /** Lease exactly this account (health is the caller's check); absent = pool pick. */
  accountId?: string;
}

export interface AccountLease {
  leaseId: string;
  accountId: string;
  tenantId: string;
  platform: string;
  purpose: string;
  holder: string;
  acquiredAt: number;
  expiresAt: number;
  strikes: number;
}

export type LeaseRefusalReason = "none_available" | "busy" | "budget" | "reauth" | "not_found";
export type LeaseAcquireResult =
  | { ok: true; lease: AccountLease }
  | { ok: false; reason: LeaseRefusalReason; retryAfterMs?: number };

export interface LeaseOutcome {
  strikes?: number;
  reauthRequired?: boolean;
  lastBlockReason?: string | null;
  /** Held but never used: give the budget unit back. */
  refund?: boolean;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const at = (ms: number) => new Date(ms);

type Row = Record<string, unknown>;
async function rows(db: Db, q: SQL): Promise<Row[]> {
  const res = await db.execute(q);
  return (res as unknown as { rows: Row[] }).rows;
}
const ms = (v: unknown): number | undefined => (v == null ? undefined : new Date(v as string | Date).getTime());

export class AccountLeaseStore {
  constructor(private _db?: Db) {}
  private scope<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
    return inTenant(this._db, tenantId, fn);
  }

  async acquireLease(req: LeaseRequest): Promise<LeaseAcquireResult> {
    const { tenantId, platform, now, budget } = req;
    if (req.accountId !== undefined && !UUID.test(req.accountId)) return { ok: false, reason: "not_found" };
    const hourStart = at(Math.floor(now / HOUR_MS) * HOUR_MS);
    const dayStart = at(Math.floor(now / DAY_MS) * DAY_MS);
    const nowAt = at(now);
    const which = req.accountId !== undefined
      ? sql`pa.id = ${req.accountId}`
      : sql`pa.platform = ${platform} AND pa.external_org_id IS NULL`;
    const free = sql`(l.lease_expires_at IS NULL OR l.lease_expires_at <= ${nowAt})`;
    const withinBudget = sql`(${budget.perHour} = 0 OR l.hour_window_start IS DISTINCT FROM ${hourStart} OR l.hour_count < ${budget.perHour})
      AND (${budget.perDay} = 0 OR l.day_window_start IS DISTINCT FROM ${dayStart} OR l.day_count < ${budget.perDay})`;
    const healthy = req.accountId !== undefined
      ? sql`TRUE`
      : sql`NOT l.reauth_required AND (pa.health = 'healthy'
          OR (pa.health = 'cooling' AND (pa.cooldown_until IS NULL OR pa.cooldown_until <= ${nowAt})))`;

    return this.scope(tenantId, (db) => db.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO hypercrawl.account_leases (account_id, tenant_id)
        SELECT pa.id, pa.tenant_id FROM hypercrawl.platform_accounts pa
        WHERE pa.tenant_id = ${tenantId} AND ${which}
        ON CONFLICT (account_id) DO NOTHING`);
      const [pick] = await rows(tx, sql`SELECT l.account_id, l.strikes, pa.platform
        FROM hypercrawl.account_leases l
        JOIN hypercrawl.platform_accounts pa ON pa.id = l.account_id AND pa.tenant_id = l.tenant_id
        WHERE l.tenant_id = ${tenantId} AND ${which} AND ${free} AND ${withinBudget} AND ${healthy}
        ORDER BY GREATEST(COALESCE(l.last_leased_at, '-infinity'::timestamptz), COALESCE(pa.last_ok_at, '-infinity'::timestamptz)), pa.id
        LIMIT 1
        FOR UPDATE OF l SKIP LOCKED`);
      if (!pick) return this.refusal(tx, req, nowAt);
      const leaseId = randomUUID();
      const expires = at(now + req.ttlMs);
      const [won] = await rows(tx, sql`UPDATE hypercrawl.account_leases SET
          lease_id = ${leaseId}, holder = ${req.holder}, purpose = ${req.purpose},
          leased_at = ${nowAt}, heartbeat_at = ${nowAt}, lease_expires_at = ${expires}, last_leased_at = ${nowAt},
          hour_count = CASE WHEN hour_window_start = ${hourStart} THEN hour_count + 1 ELSE 1 END,
          hour_window_start = ${hourStart},
          day_count = CASE WHEN day_window_start = ${dayStart} THEN day_count + 1 ELSE 1 END,
          day_window_start = ${dayStart},
          updated_at = now()
        WHERE tenant_id = ${tenantId} AND account_id = ${pick.account_id as string}
          AND (lease_expires_at IS NULL OR lease_expires_at <= ${nowAt})
        RETURNING account_id`);
      if (!won) return { ok: false as const, reason: "busy" as const };
      return {
        ok: true as const,
        lease: {
          leaseId, accountId: pick.account_id as string, tenantId, platform: pick.platform as string,
          purpose: req.purpose, holder: req.holder, acquiredAt: now, expiresAt: now + req.ttlMs,
          strikes: Number(pick.strikes ?? 0),
        },
      };
    }));
  }

  /** Why nothing could be leased (one named account: busy, budget, or not found). */
  private async refusal(tx: Db, req: LeaseRequest, nowAt: Date): Promise<LeaseAcquireResult> {
    if (req.accountId === undefined) return { ok: false, reason: "none_available" };
    const [row] = await rows(tx, sql`SELECT l.lease_expires_at, l.hour_window_start, l.hour_count, l.day_window_start, l.day_count
      FROM hypercrawl.platform_accounts pa LEFT JOIN hypercrawl.account_leases l ON l.account_id = pa.id
      WHERE pa.tenant_id = ${req.tenantId} AND pa.id = ${req.accountId}`);
    if (!row) return { ok: false, reason: "not_found" };
    const now = nowAt.getTime();
    const expires = ms(row.lease_expires_at);
    if (expires !== undefined && expires > now) return { ok: false, reason: "busy", retryAfterMs: expires - now };
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
    const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
    let wait = 0;
    if (req.budget.perDay > 0 && ms(row.day_window_start) === dayStart && Number(row.day_count) >= req.budget.perDay) wait = dayStart + DAY_MS - now;
    if (req.budget.perHour > 0 && ms(row.hour_window_start) === hourStart && Number(row.hour_count) >= req.budget.perHour) wait = Math.max(wait, hourStart + HOUR_MS - now);
    if (wait > 0) return { ok: false, reason: "budget", retryAfterMs: wait };
    // Free and within budget, yet skipped: another acquirer holds the row lock right now.
    return { ok: false, reason: "busy" };
  }

  async heartbeatLease(lease: AccountLease, ttlMs: number, now: number): Promise<boolean> {
    return this.scope(lease.tenantId, async (db) => {
      const out = await rows(db, sql`UPDATE hypercrawl.account_leases
        SET lease_expires_at = ${at(now + ttlMs)}, heartbeat_at = ${at(now)}, updated_at = now()
        WHERE tenant_id = ${lease.tenantId} AND account_id = ${lease.accountId} AND lease_id = ${lease.leaseId}
          AND lease_expires_at > ${at(now)}
        RETURNING account_id`);
      return out.length === 1;
    });
  }

  async releaseLease(lease: AccountLease, outcome: LeaseOutcome, _now: number): Promise<void> {
    const setReason = outcome.lastBlockReason !== undefined;
    await this.scope(lease.tenantId, (db) => db.transaction(async (tx) => {
      await tx.execute(sql`UPDATE hypercrawl.account_leases
        SET lease_id = NULL, holder = NULL, purpose = NULL, lease_expires_at = NULL, updated_at = now(),
          hour_count = CASE WHEN ${outcome.refund === true} THEN GREATEST(hour_count - 1, 0) ELSE hour_count END,
          day_count = CASE WHEN ${outcome.refund === true} THEN GREATEST(day_count - 1, 0) ELSE day_count END
        WHERE tenant_id = ${lease.tenantId} AND account_id = ${lease.accountId} AND lease_id = ${lease.leaseId}`);
      if (outcome.strikes === undefined && outcome.reauthRequired === undefined && !setReason) return;
      // Outcome fields describe the ACCOUNT, so they land even if the lease was lost.
      await tx.execute(sql`UPDATE hypercrawl.account_leases SET
          strikes = COALESCE(${outcome.strikes ?? null}::int, strikes),
          reauth_required = COALESCE(${outcome.reauthRequired ?? null}::boolean, reauth_required),
          last_block_reason = CASE WHEN ${setReason} THEN ${outcome.lastBlockReason ?? null}::text ELSE last_block_reason END,
          updated_at = now()
        WHERE tenant_id = ${lease.tenantId} AND account_id = ${lease.accountId}`);
    }));
  }

}

/** A new login was saved for this account: it no longer needs re-auth. Runs on `db` as given. */
export async function clearReauth(db: Db, tenantId: string, accountId: string): Promise<void> {
  await db.execute(sql`UPDATE hypercrawl.account_leases
    SET reauth_required = FALSE, updated_at = now() WHERE tenant_id = ${tenantId} AND account_id = ${accountId}`);
}
