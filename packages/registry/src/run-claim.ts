import type { SQL } from "drizzle-orm";
import { and, eq, gt, isNull, sql } from "@hypercrawl/db/orm";
import { runs, tenants, type Db, type RunRow } from "@hypercrawl/db";

export type RunTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Production clocks run in PostgreSQL after connection and lock waits. */
export function runClock(now?: Date): SQL {
  if (now === undefined) return sql`clock_timestamp()`;
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid run clock");
  return sql`${now.toISOString()}::timestamptz`;
}

export function validateLease(leaseMs: number): void {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new Error("Run lease must be positive integer milliseconds");
}

export function activeRunWhere(run: RunRow, token: string, now?: Date): SQL | undefined {
  return and(eq(runs.tenantId, run.tenantId), eq(runs.id, run.id),
    eq(runs.status, "running"), eq(runs.claimToken, token), gt(runs.claimExpiresAt, runClock(now)));
}

export async function lockLiveTenant(tx: RunTransaction, tenantId: string): Promise<boolean> {
  const rows = await tx.select({ id: tenants.id }).from(tenants)
    .where(and(eq(tenants.id, tenantId), isNull(tenants.deletedAt))).for("share");
  return rows.length === 1;
}

/** Tenant → run matches DatasetStore's lock order and excludes deleted tenants. */
export async function withActiveRun<T>(
  db: Db, runId: string, claimToken: string, now: Date | undefined,
  write: (tx: RunTransaction, run: RunRow, now?: Date) => Promise<T>,
): Promise<T | null> {
  const instant = now === undefined ? undefined : new Date(now.getTime());
  const clock = runClock(instant);
  return db.transaction(async (tx) => {
    const [candidate] = await tx.select({ tenantId: runs.tenantId }).from(runs).where(eq(runs.id, runId));
    if (!candidate || !await lockLiveTenant(tx, candidate.tenantId)) return null;
    const scope = and(eq(runs.tenantId, candidate.tenantId), eq(runs.id, runId));
    await tx.select({ id: runs.id }).from(runs).where(scope).for("update");
    // Check expiry in a new statement after acquiring the run lock.
    const [run] = await tx.select().from(runs).where(and(scope,
      eq(runs.status, "running"), eq(runs.claimToken, claimToken), gt(runs.claimExpiresAt, clock)));
    return run ? write(tx, run, instant) : null;
  });
}
