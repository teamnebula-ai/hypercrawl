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
 * Every comparison and every stamp (expiry, heartbeat, LRU, budget windows,
 * cooldown) uses the DATABASE clock (`now()`), never the caller's: workers
 * whose host clocks disagree by minutes still agree on who holds an account.
 * `LeaseRequest.now` / the `now` arguments are accepted for interface parity
 * with the in-memory leaser and ignored here.
 *
 * The types mirror @hypercrawl/platforms' AccountLeaser structurally; the
 * registry does not depend on the platforms package (see accounts.ts).
 */

import { randomUUID } from "node:crypto";
import type { SQL } from "drizzle-orm";
import { sql } from "@hypercrawl/db/orm";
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
/** Start of the current UTC hour / day on the database clock. */
const HOUR_START = sql`date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
const DAY_START = sql`date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;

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
    const { tenantId, platform, budget } = req;
    if (req.accountId !== undefined && !UUID.test(req.accountId)) return { ok: false, reason: "not_found" };
    const which = req.accountId !== undefined
      ? sql`pa.id = ${req.accountId}`
      : sql`pa.platform = ${platform} AND pa.external_org_id IS NULL`;
    const free = sql`(l.lease_expires_at IS NULL OR l.lease_expires_at <= now())`;
    const withinBudget = sql`(${budget.perHour} = 0 OR l.hour_window_start IS DISTINCT FROM ${HOUR_START} OR l.hour_count < ${budget.perHour})
      AND (${budget.perDay} = 0 OR l.day_window_start IS DISTINCT FROM ${DAY_START} OR l.day_count < ${budget.perDay})`;
    const healthy = req.accountId !== undefined
      ? sql`TRUE`
      : sql`NOT l.reauth_required AND (pa.health = 'healthy'
          OR (pa.health = 'cooling' AND (pa.cooldown_until IS NULL OR pa.cooldown_until <= now())))`;
    const ttlSecs = req.ttlMs / 1000;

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
      if (!pick) return this.refusal(tx, req);
      const leaseId = randomUUID();
      const [won] = await rows(tx, sql`UPDATE hypercrawl.account_leases SET
          lease_id = ${leaseId}, holder = ${req.holder}, purpose = ${req.purpose},
          leased_at = now(), heartbeat_at = now(), lease_expires_at = now() + make_interval(secs => ${ttlSecs}::double precision),
          last_leased_at = now(),
          hour_count = CASE WHEN hour_window_start = ${HOUR_START} THEN hour_count + 1 ELSE 1 END,
          hour_window_start = ${HOUR_START},
          day_count = CASE WHEN day_window_start = ${DAY_START} THEN day_count + 1 ELSE 1 END,
          day_window_start = ${DAY_START},
          updated_at = now()
        WHERE tenant_id = ${tenantId} AND account_id = ${pick.account_id as string}
          AND (lease_expires_at IS NULL OR lease_expires_at <= now())
        RETURNING account_id, leased_at, lease_expires_at`);
      if (!won) return { ok: false as const, reason: "busy" as const };
      return {
        ok: true as const,
        lease: {
          leaseId, accountId: pick.account_id as string, tenantId, platform: pick.platform as string,
          purpose: req.purpose, holder: req.holder, acquiredAt: ms(won.leased_at)!, expiresAt: ms(won.lease_expires_at)!,
          strikes: Number(pick.strikes ?? 0),
        },
      };
    }));
  }

  /** Why nothing could be leased (one named account: busy, budget, or not found), timed on the database clock. */
  private async refusal(tx: Db, req: LeaseRequest): Promise<LeaseAcquireResult> {
    if (req.accountId === undefined) return { ok: false, reason: "none_available" };
    const [row] = await rows(tx, sql`SELECT now() AS db_now, l.lease_expires_at, l.hour_window_start, l.hour_count, l.day_window_start, l.day_count
      FROM hypercrawl.platform_accounts pa LEFT JOIN hypercrawl.account_leases l ON l.account_id = pa.id
      WHERE pa.tenant_id = ${req.tenantId} AND pa.id = ${req.accountId}`);
    if (!row) return { ok: false, reason: "not_found" };
    const now = ms(row.db_now)!;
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

  async heartbeatLease(lease: AccountLease, ttlMs: number, _now?: number): Promise<boolean> {
    return this.scope(lease.tenantId, async (db) => {
      const out = await rows(db, sql`UPDATE hypercrawl.account_leases
        SET lease_expires_at = now() + make_interval(secs => ${ttlMs / 1000}::double precision), heartbeat_at = now(), updated_at = now()
        WHERE tenant_id = ${lease.tenantId} AND account_id = ${lease.accountId} AND lease_id = ${lease.leaseId}
          AND lease_expires_at > now()
        RETURNING account_id`);
      return out.length === 1;
    });
  }

  async releaseLease(lease: AccountLease, outcome: LeaseOutcome, _now?: number): Promise<void> {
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
