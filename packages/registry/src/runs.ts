/**
 * Run store — the async-job lifecycle and the claim queue that makes the
 * in-process executor (and, later, N separate workers) correct without code
 * changes. Tenant-facing calls inject the RLS app transaction. Global claim and
 * completion workers omit it and use the service client.
 *
 * The claim is `SELECT ... FOR UPDATE SKIP LOCKED` inside a transaction: a
 * concurrent claimer sees the locked row and skips it, so two workers never
 * claim the same run. `attempt` accrues on every claim; the executor's retry
 * policy reads it (a third failure is terminal).
 */

import { randomUUID } from "node:crypto";
import { and, eq, lte, or, sql } from "drizzle-orm";
import {
  getDb,
  datasets,
  datasetItems,
  runs,
  webhooks,
  webhookDeliveries,
  type Db,
  type RunRow,
} from "@hypercrawl/db";

export interface EnqueueInput {
  [key: string]: unknown;
}

export interface ListRunsOptions {
  status?: string;
  limit?: number;
}

const DATASET_INSERT_BATCH_SIZE = 1_000;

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
  async enqueue(
    tenantId: string,
    kind: string,
    input: EnqueueInput = {},
  ): Promise<RunRow> {
    const [row] = await this.db
      .insert(runs)
      .values({ tenantId, kind, input })
      .returning();
    return row!;
  }

  /**
   * Atomically claim the oldest queued run across all tenants: lock one queued
   * row with SKIP LOCKED, flip it to `running`, stamp `started_at`, and bump
   * `attempt`. Returns null when nothing is claimable (queue empty, or every
   * queued row is already locked by a peer).
   */
  async claimNext(
    now: Date = new Date(),
    leaseMs = 30 * 60_000,
  ): Promise<RunRow | null> {
    return this.db.transaction(async (tx) => {
      const picked = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(
          or(
            eq(runs.status, "queued"),
            and(eq(runs.status, "running"), lte(runs.claimExpiresAt, now)),
          ),
        )
        .orderBy(runs.createdAt)
        .limit(1)
        .for("update", { skipLocked: true });
      if (picked.length === 0) return null;
      const [row] = await tx
        .update(runs)
        .set({
          status: "running",
          startedAt: now,
          claimToken: randomUUID(),
          claimExpiresAt: new Date(now.getTime() + leaseMs),
          attempt: sql`${runs.attempt} + 1`,
        })
        .where(eq(runs.id, picked[0]!.id))
        .returning();
      return row ?? null;
    });
  }

  /** Extend an active claim. Returns false after the claim has been fenced or completed. */
  async renewClaim(
    runId: string,
    claimToken: string,
    now: Date = new Date(),
    leaseMs = 30 * 60_000,
  ): Promise<boolean> {
    const rows = await this.db
      .update(runs)
      .set({ claimExpiresAt: new Date(now.getTime() + leaseMs) })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.status, "running"),
          eq(runs.claimToken, claimToken),
        ),
      )
      .returning({ id: runs.id });
    return rows.length === 1;
  }

  /** Mark a claimed run succeeded, recording its dataset and cost. */
  async complete(
    runId: string,
    claimToken: string,
    result: { datasetId: string; costUsd?: number },
  ): Promise<void> {
    await this.finish(
      runId,
      claimToken,
      "run.succeeded",
      {
        status: "succeeded",
        datasetId: result.datasetId,
        finishedAt: new Date(),
        claimToken: null,
        claimExpiresAt: null,
      },
      result.costUsd ?? 0,
    );
  }

  /**
   * Atomically publish a claimed run's result set, terminal state, and webhook
   * outbox. The row lock fences workers whose claim expired before persistence.
   */
  async completeWithResults(
    runId: string,
    claimToken: string,
    result: { datasetName: string; items: unknown[]; costUsd?: number },
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [claimed] = await tx
        .select({ id: runs.id, tenantId: runs.tenantId })
        .from(runs)
        .where(
          and(
            eq(runs.id, runId),
            eq(runs.status, "running"),
            eq(runs.claimToken, claimToken),
          ),
        )
        .limit(1)
        .for("update");
      if (!claimed) return;

      const [dataset] = await tx
        .insert(datasets)
        .values({ tenantId: claimed.tenantId, name: result.datasetName, runId })
        .onConflictDoUpdate({
          target: datasets.runId,
          set: { name: result.datasetName },
        })
        .returning({ id: datasets.id });
      await tx
        .delete(datasetItems)
        .where(eq(datasetItems.datasetId, dataset!.id));
      for (
        let offset = 0;
        offset < result.items.length;
        offset += DATASET_INSERT_BATCH_SIZE
      ) {
        const batch = result.items.slice(
          offset,
          offset + DATASET_INSERT_BATCH_SIZE,
        );
        await tx.insert(datasetItems).values(
          batch.map((data, index) => ({
            tenantId: claimed.tenantId,
            datasetId: dataset!.id,
            seq: offset + index + 1,
            data,
          })),
        );
      }
      await tx
        .update(datasets)
        .set({ itemCount: result.items.length })
        .where(eq(datasets.id, dataset!.id));
      await tx
        .update(runs)
        .set({
          status: "succeeded",
          datasetId: dataset!.id,
          costUsd: sql`${runs.costUsd} + ${result.costUsd ?? 0}`,
          finishedAt: new Date(),
          claimToken: null,
          claimExpiresAt: null,
        })
        .where(and(eq(runs.id, runId), eq(runs.claimToken, claimToken)));

      const hooks = await tx
        .select({ id: webhooks.id })
        .from(webhooks)
        .where(
          and(
            eq(webhooks.tenantId, claimed.tenantId),
            eq(webhooks.event, "run.succeeded"),
            eq(webhooks.enabled, true),
          ),
        );
      if (hooks.length > 0) {
        await tx
          .insert(webhookDeliveries)
          .values(
            hooks.map((hook) => ({
              tenantId: claimed.tenantId,
              webhookId: hook.id,
              runId,
              status: "pending",
            })),
          )
          .onConflictDoNothing({
            target: [webhookDeliveries.webhookId, webhookDeliveries.runId],
          });
      }
    });
  }

  /** Mark a run terminally failed with the error text. */
  async fail(
    runId: string,
    claimToken: string,
    error: string,
    costUsd = 0,
  ): Promise<void> {
    await this.finish(
      runId,
      claimToken,
      "run.failed",
      {
        status: "failed",
        error,
        finishedAt: new Date(),
        claimToken: null,
        claimExpiresAt: null,
      },
      costUsd,
    );
  }

  /** Commit terminal state and its webhook outbox rows together. */
  private async finish(
    runId: string,
    claimToken: string,
    event: "run.succeeded" | "run.failed",
    values: Partial<RunRow>,
    costUsd = 0,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [finished] = await tx
        .update(runs)
        .set({ ...values, costUsd: sql`${runs.costUsd} + ${costUsd}` })
        .where(
          and(
            eq(runs.id, runId),
            eq(runs.status, "running"),
            eq(runs.claimToken, claimToken),
          ),
        )
        .returning({ id: runs.id, tenantId: runs.tenantId });
      if (!finished) return;

      const hooks = await tx
        .select({ id: webhooks.id })
        .from(webhooks)
        .where(
          and(
            eq(webhooks.tenantId, finished.tenantId),
            eq(webhooks.event, event),
            eq(webhooks.enabled, true),
          ),
        );
      if (hooks.length > 0) {
        await tx
          .insert(webhookDeliveries)
          .values(
            hooks.map((hook) => ({
              tenantId: finished.tenantId,
              webhookId: hook.id,
              runId: finished.id,
              status: "pending",
            })),
          )
          .onConflictDoNothing({
            target: [webhookDeliveries.webhookId, webhookDeliveries.runId],
          });
      }
    });
  }

  /** Return a claimed run to the queue for another attempt (retry path). */
  async requeue(runId: string, claimToken: string, costUsd = 0): Promise<void> {
    await this.db
      .update(runs)
      .set({
        status: "queued",
        startedAt: null,
        claimToken: null,
        claimExpiresAt: null,
        costUsd: sql`${runs.costUsd} + ${costUsd}`,
      })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.status, "running"),
          eq(runs.claimToken, claimToken),
        ),
      );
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
