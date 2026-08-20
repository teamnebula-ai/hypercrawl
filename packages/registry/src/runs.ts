/**
 * Run store — the async-job lifecycle and the claim queue that makes the
 * in-process executor (and, later, N separate workers) correct without code
 * changes. Backed by @hypercrawl/db's SERVICE client (BYPASSRLS) like the other
 * stores; tenant isolation on reads is enforced in code by filtering tenant_id.
 *
 * The claim is `SELECT ... FOR UPDATE SKIP LOCKED` inside a transaction: a
 * concurrent claimer sees the locked row and skips it, so two workers never
 * claim the same run. `attempt` accrues on every claim; the executor's retry
 * policy reads it (a third failure is terminal).
 */

import { and, eq, sql } from "drizzle-orm";
import { getDb, runs, type Db, type RunRow } from "@hypercrawl/db";

export interface EnqueueInput {
  [key: string]: unknown;
}

export interface ListRunsOptions {
  status?: string;
  limit?: number;
}

export class RunStore {
  private _db: Db | undefined;

  /**
   * @param db Service-role drizzle client. When omitted, the lazy service
   *   client (getDb()) is resolved on FIRST METHOD CALL — never at
   *   construction, so importing this package needs no DATABASE_URL.
   */
  constructor(db?: Db) {
    this._db = db;
  }

  private get db(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  /** Enqueue a new run for the tenant. Returns the created (queued) row. */
  async enqueue(tenantId: string, kind: string, input: EnqueueInput = {}): Promise<RunRow> {
    const [row] = await this.db.insert(runs).values({ tenantId, kind, input }).returning();
    return row!;
  }

  /**
   * Atomically claim the oldest queued run across all tenants: lock one queued
   * row with SKIP LOCKED, flip it to `running`, stamp `started_at`, and bump
   * `attempt`. Returns null when nothing is claimable (queue empty, or every
   * queued row is already locked by a peer).
   */
  async claimNext(): Promise<RunRow | null> {
    return this.db.transaction(async (tx) => {
      const picked = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.status, "queued"))
        .orderBy(runs.createdAt)
        .limit(1)
        .for("update", { skipLocked: true });
      if (picked.length === 0) return null;
      const [row] = await tx
        .update(runs)
        .set({
          status: "running",
          startedAt: new Date(),
          attempt: sql`${runs.attempt} + 1`,
        })
        .where(eq(runs.id, picked[0]!.id))
        .returning();
      return row ?? null;
    });
  }

  /** Mark a claimed run succeeded, recording its dataset and cost. */
  async complete(
    runId: string,
    result: { datasetId: string; costUsd?: number }
  ): Promise<void> {
    await this.db
      .update(runs)
      .set({
        status: "succeeded",
        datasetId: result.datasetId,
        costUsd: result.costUsd ?? 0,
        finishedAt: new Date(),
      })
      .where(eq(runs.id, runId));
  }

  /** Mark a run terminally failed with the error text. */
  async fail(runId: string, error: string): Promise<void> {
    await this.db
      .update(runs)
      .set({ status: "failed", error, finishedAt: new Date() })
      .where(eq(runs.id, runId));
  }

  /** Return a claimed run to the queue for another attempt (retry path). */
  async requeue(runId: string): Promise<void> {
    await this.db
      .update(runs)
      .set({ status: "queued", startedAt: null })
      .where(eq(runs.id, runId));
  }

  /** A single run scoped to its tenant, or null. */
  async get(tenantId: string, runId: string): Promise<RunRow | null> {
    const rows = await this.db
      .select()
      .from(runs)
      .where(and(eq(runs.tenantId, tenantId), eq(runs.id, runId)))
      .limit(1);
    return rows[0] ?? null;
  }

  /** The tenant's runs, newest first, optionally filtered by status. */
  async list(tenantId: string, opts: ListRunsOptions = {}): Promise<RunRow[]> {
    const where = opts.status
      ? and(eq(runs.tenantId, tenantId), eq(runs.status, opts.status))
      : eq(runs.tenantId, tenantId);
    return this.db
      .select()
      .from(runs)
      .where(where)
      .orderBy(sql`${runs.createdAt} DESC`)
      .limit(opts.limit ?? 50);
  }
}
