import { randomUUID } from "node:crypto";
import { and, eq, sql } from "@hypercrawl/db/orm";
import { getDb, datasets, runs, tenants, type Db, type RunRow } from "@hypercrawl/db";
import { activeRunWhere, lockLiveTenant, runClock, validateLease, withActiveRun } from "./run-claim.js";
import { failRun } from "./run-publication.js";
import { completeRun, completeRunWithResults } from "./run-results.js";

export interface EnqueueInput { [key: string]: unknown }
export interface ListRunsOptions { status?: string; limit?: number }

function liveTenant(tenantId: string) {
  return sql`EXISTS (SELECT 1 FROM ${tenants} WHERE ${tenants.id} = ${tenantId} AND ${tenants.deletedAt} IS NULL)`;
}

/** A run whose dataset has expired is gone to readers, like the dataset itself. */
function notExpired() {
  return sql`NOT EXISTS (SELECT 1 FROM ${datasets} WHERE ${datasets.tenantId} = ${runs.tenantId}
    AND ${datasets.id} = ${runs.datasetId} AND ${datasets.expiresAt} <= now())`;
}

/** Inject a tenant transaction for requests; omit it for process-owned workers. */
export class RunStore {
  constructor(private _db?: Db) {}
  private get db(): Db { return this._db ??= getDb(); }

  async enqueue(tenantId: string, kind: string, input: EnqueueInput = {}): Promise<RunRow> {
    return this.db.transaction(async (tx) => {
      if (!await lockLiveTenant(tx, tenantId)) throw new Error("Run tenant is unavailable");
      const [row] = await tx.insert(runs).values({ tenantId, kind, input }).returning();
      return row!;
    });
  }

  async claimNext(now?: Date, leaseMs = 30 * 60_000): Promise<RunRow | null> {
    validateLease(leaseMs);
    const clock = runClock(now);
    return this.db.transaction(async (tx) => {
      // PostgreSQL takes row locks by relation order: tenant SHARE precedes run
      // UPDATE. SKIP LOCKED excludes deleting tenants and runs owned by peers.
      const picked = await tx.execute<{ id: string; tenant_id: string }>(sql`
        SELECT r.id, r.tenant_id FROM hypercrawl.tenants t
        JOIN hypercrawl.runs r ON r.tenant_id=t.id
        WHERE t.deleted_at IS NULL AND (r.status='queued' OR
          (r.status='running' AND r.claim_expires_at <= ${clock}))
        ORDER BY r.created_at, r.id LIMIT 1
        FOR SHARE OF t SKIP LOCKED FOR UPDATE OF r SKIP LOCKED`);
      const candidate = picked.rows[0];
      if (!candidate) return null;
      const [row] = await tx.update(runs).set({
        status: "running", startedAt: clock, claimToken: randomUUID(),
        claimExpiresAt: sql`${clock} + ${leaseMs} * interval '1 millisecond'`,
        attempt: sql`${runs.attempt} + 1`,
      }).where(and(eq(runs.tenantId, candidate.tenant_id), eq(runs.id, candidate.id))).returning();
      return row ?? null;
    });
  }

  async renewClaim(runId: string, claimToken: string, now?: Date, leaseMs = 30 * 60_000): Promise<boolean> {
    validateLease(leaseMs);
    const clock = runClock(now);
    return (await withActiveRun(this.db, runId, claimToken, now, async (tx, run, instant) => {
      const rows = await tx.update(runs).set({ claimExpiresAt: sql`${clock} + ${leaseMs} * interval '1 millisecond'` })
        .where(activeRunWhere(run, claimToken, instant)).returning({ id: runs.id });
      return rows.length === 1;
    })) === true;
  }

  async requeue(runId: string, claimToken: string, costUsd = 0, now?: Date): Promise<void> {
    if (!Number.isFinite(costUsd) || costUsd < 0) throw new Error("Run cost must be finite and nonnegative");
    await withActiveRun(this.db, runId, claimToken, now, async (tx, run, instant) => {
      await tx.update(runs).set({ status: "queued", startedAt: null, claimToken: null,
        claimExpiresAt: null, costUsd: sql`${runs.costUsd} + ${costUsd}` })
        .where(activeRunWhere(run, claimToken, instant));
    });
  }

  async fail(runId: string, claimToken: string, error: string, costUsd = 0, now?: Date): Promise<void> {
    await failRun(this.db, runId, claimToken, error, costUsd, now);
  }

  async complete(runId: string, claimToken: string, result: { datasetId: string; costUsd?: number }, now?: Date): Promise<void> {
    await completeRun(this.db, runId, claimToken, result, now);
  }

  async completeWithResults(runId: string, claimToken: string,
    result: { datasetName: string; items: unknown[]; costUsd?: number }, now?: Date): Promise<void> {
    await completeRunWithResults(this.db, runId, claimToken, result, now);
  }

  async get(tenantId: string, runId: string): Promise<RunRow | null> {
    const [row] = await this.db.select().from(runs)
      .where(and(eq(runs.tenantId, tenantId), eq(runs.id, runId), liveTenant(tenantId), notExpired())).limit(1);
    return row ?? null;
  }

  async list(tenantId: string, opts: ListRunsOptions = {}): Promise<RunRow[]> {
    const where = opts.status ? and(eq(runs.tenantId, tenantId), eq(runs.status, opts.status)) : eq(runs.tenantId, tenantId);
    return this.db.select().from(runs).where(and(where, liveTenant(tenantId), notExpired()))
      .orderBy(sql`${runs.createdAt} DESC`, runs.id).limit(opts.limit ?? 50);
  }
}
