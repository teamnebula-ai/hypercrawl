/**
 * Dataset store — the result container a run lands in. One dataset
 * per run; items carry a per-dataset monotonic `seq` so pagination is a stable
 * `ORDER BY seq`. Tenant-facing reads inject the RLS app transaction. Executor
 * writes omit it and use the service client.
 *
 * append() locks the dataset row (`FOR UPDATE`), reads `item_count`, assigns the
 * next seq block from it, inserts, and bumps the counter — so concurrent appends
 * to the same dataset never collide on the unique (dataset_id, seq) constraint.
 */

import { and, asc, eq, sql } from "drizzle-orm";
import { getDb, datasets, datasetItems, type Db, type DatasetRow } from "@hypercrawl/db";

export interface DatasetItem {
  seq: number;
  data: unknown;
}

export interface ItemsQuery {
  limit?: number;
  offset?: number;
}

export class DatasetStore {
  private _db: Db | undefined;

  constructor(db?: Db) {
    this._db = db;
  }

  private get db(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  /** Create an empty dataset for a run, or return the existing retry target. */
  async create(tenantId: string, input: { name: string; runId: string }): Promise<DatasetRow> {
    const [inserted] = await this.db
      .insert(datasets)
      .values({ tenantId, name: input.name, runId: input.runId })
      .onConflictDoNothing({ target: datasets.runId })
      .returning();
    if (inserted) return inserted;

    const [existing] = await this.db
      .select()
      .from(datasets)
      .where(and(eq(datasets.tenantId, tenantId), eq(datasets.runId, input.runId)))
      .limit(1);
    if (!existing) throw new Error(`dataset for run ${input.runId} not found for tenant ${tenantId}`);
    return existing;
  }

  /**
   * Atomically replace a dataset's result set. Executor retries use this so a
   * failure after persistence cannot append duplicate or stale results.
   */
  async replace(tenantId: string, datasetId: string, items: unknown[]): Promise<number> {
    return this.db.transaction(async (tx) => {
      const [ds] = await tx
        .select({ id: datasets.id })
        .from(datasets)
        .where(and(eq(datasets.tenantId, tenantId), eq(datasets.id, datasetId)))
        .limit(1)
        .for("update");
      if (!ds) throw new Error(`dataset ${datasetId} not found for tenant ${tenantId}`);

      await tx.delete(datasetItems).where(eq(datasetItems.datasetId, datasetId));
      if (items.length > 0) {
        await tx.insert(datasetItems).values(
          items.map((data, i) => ({ tenantId, datasetId, seq: i + 1, data }))
        );
      }
      await tx.update(datasets).set({ itemCount: items.length }).where(eq(datasets.id, datasetId));
      return items.length;
    });
  }

  /**
   * Append items to a dataset, assigning consecutive seq values after the
   * current count. Returns the new total item_count. No-op returns the count
   * unchanged for an empty batch.
   */
  async append(tenantId: string, datasetId: string, items: unknown[]): Promise<number> {
    if (items.length === 0) {
      const ds = await this.get(tenantId, datasetId);
      return ds?.itemCount ?? 0;
    }
    return this.db.transaction(async (tx) => {
      const [ds] = await tx
        .select({ itemCount: datasets.itemCount })
        .from(datasets)
        .where(and(eq(datasets.tenantId, tenantId), eq(datasets.id, datasetId)))
        .limit(1)
        .for("update");
      if (!ds) throw new Error(`dataset ${datasetId} not found for tenant ${tenantId}`);
      const base = ds.itemCount;
      await tx.insert(datasetItems).values(
        items.map((data, i) => ({
          tenantId,
          datasetId,
          seq: base + i + 1,
          data,
        }))
      );
      const total = base + items.length;
      await tx.update(datasets).set({ itemCount: total }).where(eq(datasets.id, datasetId));
      return total;
    });
  }

  /** A single dataset scoped to its tenant, or null. */
  async get(tenantId: string, datasetId: string): Promise<DatasetRow | null> {
    const rows = await this.db
      .select()
      .from(datasets)
      .where(and(eq(datasets.tenantId, tenantId), eq(datasets.id, datasetId)))
      .limit(1);
    return rows[0] ?? null;
  }

  /** A page of items ordered by seq. */
  async items(tenantId: string, datasetId: string, q: ItemsQuery): Promise<DatasetItem[]> {
    const rows = await this.db
      .select({ seq: datasetItems.seq, data: datasetItems.data })
      .from(datasetItems)
      .where(and(eq(datasetItems.tenantId, tenantId), eq(datasetItems.datasetId, datasetId)))
      .orderBy(asc(datasetItems.seq))
      .limit(q.limit ?? 100)
      .offset(q.offset ?? 0);
    return rows;
  }
}
