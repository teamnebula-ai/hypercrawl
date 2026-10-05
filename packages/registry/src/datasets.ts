import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { getDb, datasets, datasetItems, runs, tenants, type Db, type DatasetRow } from "@hypercrawl/db";

export interface DatasetItem { seq: number; data: unknown }
export interface ItemsQuery { limit?: number; offset?: number }

function requireScope(tenantId: string, id: string): void {
  if (typeof tenantId !== "string" || tenantId.trim().length === 0) {
    throw new Error("DatasetStore requires a nonempty tenant ID");
  }
  if (typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error("DatasetStore requires a valid record ID");
  }
}

function jsonItems(items: unknown[]): string[] {
  if (!Array.isArray(items)) throw new Error("dataset items must be an array");
  return Array.from(items, (data) => {
    try {
      const value = JSON.stringify(data);
      if (value === undefined) throw new Error();
      return value;
    } catch {
      throw new Error("dataset items must contain JSON-serializable values");
    }
  });
}

/** Include the active tenant and both directions of any published run link. */
function visible(tenantId: string, datasetId: string) {
  return and(eq(datasets.tenantId, tenantId), eq(datasets.id, datasetId),
    sql`EXISTS (SELECT 1 FROM ${tenants} WHERE ${tenants.id} = ${tenantId} AND ${tenants.deletedAt} IS NULL)`,
    sql`EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.tenantId} = ${tenantId}
      AND ${runs.id} = ${datasets.runId} AND (${runs.datasetId} IS NULL OR ${runs.datasetId} = ${datasets.id}))`,
    sql`NOT EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.tenantId} = ${tenantId}
      AND ${runs.datasetId} = ${datasets.id} AND ${runs.id} <> ${datasets.runId})`);
}

/** Ordered result storage; claim-fenced RunStore completion owns publication. */
export class DatasetStore {
  constructor(private _db?: Db) {}
  private get db(): Db { return this._db ??= getDb(); }

  private async lockTenant(tx: Db, tenantId: string): Promise<void> {
    const [tenant] = await tx.select({ id: tenants.id }).from(tenants)
      .where(and(eq(tenants.id, tenantId), isNull(tenants.deletedAt))).limit(1).for("share");
    if (!tenant) throw new Error("dataset tenant is not active");
  }

  private async lockRun(tx: Db, tenantId: string, runId: string): Promise<void> {
    const [run] = await tx.select({ id: runs.id }).from(runs)
      .where(and(eq(runs.tenantId, tenantId), eq(runs.id, runId))).limit(1).for("update");
    if (!run) throw new Error("dataset run not found for tenant");
  }

  private async lockDataset(tx: Db, tenantId: string, datasetId: string): Promise<DatasetRow> {
    await this.lockTenant(tx, tenantId);
    const [ref] = await tx.select({ runId: datasets.runId }).from(datasets)
      .where(and(eq(datasets.tenantId, tenantId), eq(datasets.id, datasetId))).limit(1);
    if (!ref) throw new Error("dataset not found for tenant");
    await this.lockRun(tx, tenantId, ref.runId);
    const [dataset] = await tx.select().from(datasets)
      .where(and(visible(tenantId, datasetId), eq(datasets.runId, ref.runId))).limit(1).for("update");
    if (!dataset) throw new Error("dataset run relationship is invalid");
    return dataset;
  }

  /** Create or reuse one empty result container; leave the run pointer for completion. */
  async create(tenantId: string, input: { name: string; runId: string }): Promise<DatasetRow> {
    const runId = input?.runId;
    const name = input?.name;
    requireScope(tenantId, runId);
    if (typeof name !== "string" || name.trim().length === 0) {
      throw new Error("dataset name must be nonempty");
    }
    return this.db.transaction(async (tx) => {
      await this.lockTenant(tx as Db, tenantId);
      await this.lockRun(tx as Db, tenantId, runId);
      const [inserted] = await tx.insert(datasets).values({ tenantId, name, runId })
        .onConflictDoNothing({ target: datasets.runId }).returning();
      const [existing] = inserted ? [inserted] : await tx.select().from(datasets)
        .where(and(eq(datasets.tenantId, tenantId), eq(datasets.runId, runId))).limit(1);
      if (!existing || !(await tx.select({ id: datasets.id }).from(datasets)
        .where(visible(tenantId, existing.id)).limit(1))[0]) {
        throw new Error("dataset run relationship is invalid");
      }
      return existing;
    });
  }

  private async write(tenantId: string, datasetId: string, items: unknown[], replace: boolean): Promise<number> {
    requireScope(tenantId, datasetId);
    const values = jsonItems(items);
    return this.db.transaction(async (tx) => {
      const dataset = await this.lockDataset(tx as Db, tenantId, datasetId);
      const base = replace ? 0 : dataset.itemCount;
      const total = base + values.length;
      if (!Number.isInteger(base) || base < 0 || total > 2_147_483_647) {
        throw new Error("dataset item count is invalid");
      }
      if (!replace && values.length === 0) return base;
      const scope = and(eq(datasetItems.tenantId, tenantId), eq(datasetItems.datasetId, datasetId));
      if (replace) await tx.delete(datasetItems).where(scope);
      for (let offset = 0; offset < values.length; offset += 1000) {
        await tx.insert(datasetItems).values(values.slice(offset, offset + 1000)
          .map((data, index) => ({ tenantId, datasetId, seq: base + offset + index + 1, data: sql`${data}::jsonb` })));
      }
      await tx.update(datasets).set({ itemCount: total })
        .where(and(eq(datasets.tenantId, tenantId), eq(datasets.id, datasetId)));
      return total;
    });
  }

  /** Replace all results atomically, resetting the sequence for retries. */
  replace(tenantId: string, datasetId: string, items: unknown[]): Promise<number> {
    return this.write(tenantId, datasetId, items, true);
  }

  /** Append a consecutive sequence block; an empty batch still checks ownership. */
  append(tenantId: string, datasetId: string, items: unknown[]): Promise<number> {
    return this.write(tenantId, datasetId, items, false);
  }

  async get(tenantId: string, datasetId: string): Promise<DatasetRow | null> {
    requireScope(tenantId, datasetId);
    return (await this.db.select().from(datasets).where(visible(tenantId, datasetId)).limit(1))[0] ?? null;
  }

  async items(tenantId: string, datasetId: string, query: ItemsQuery): Promise<DatasetItem[]> {
    requireScope(tenantId, datasetId);
    if (query === null || typeof query !== "object" || Array.isArray(query)) {
      throw new Error("dataset pagination requires an object");
    }
    const limit = query.limit ?? 100;
    const offset = query.offset ?? 0;
    if (![limit, offset].every((value) => Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647)) {
      throw new Error("dataset pagination requires non-negative PostgreSQL integers");
    }
    return this.db.select({ seq: datasetItems.seq, data: datasetItems.data }).from(datasetItems)
      .innerJoin(datasets, and(eq(datasets.tenantId, datasetItems.tenantId), eq(datasets.id, datasetItems.datasetId)))
      .where(and(eq(datasetItems.tenantId, tenantId), eq(datasetItems.datasetId, datasetId), visible(tenantId, datasetId)))
      .orderBy(asc(datasetItems.seq)).limit(limit).offset(offset);
  }
}
