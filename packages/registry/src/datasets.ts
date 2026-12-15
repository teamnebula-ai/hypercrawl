import { and, asc, eq, isNull, sql } from "@hypercrawl/db/orm";
import { getDb, datasets, datasetItems, runs, tenants, type Db, type DatasetRow } from "@hypercrawl/db";

export interface DatasetItem { seq: number; data: unknown }
export interface ItemsQuery { limit?: number; offset?: number }

/** Page scrapes from the Collector are kept 72 hours, then hidden and purged. Not caller-configurable. */
export const PAGE_SCRAPE_TTL_MS = 72 * 60 * 60 * 1000;
export const PAGE_SCRAPE_RUN_KIND = "page_scrape";
export interface PageScrapeInput {
  name: string; sourceUrl: string; title: string; kind: string; rows: Record<string, unknown>[];
}

/** An expired dataset reads as absent even before the retention sweep deletes it. */
export function datasetLive() {
  return sql`(${datasets.expiresAt} IS NULL OR ${datasets.expiresAt} > now())`;
}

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
  return and(eq(datasets.tenantId, tenantId), eq(datasets.id, datasetId), datasetLive(),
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

  /**
   * Save one user-initiated page scrape as a finished run plus its dataset, in
   * one transaction under the caller's tenant. The row expires PAGE_SCRAPE_TTL_MS
   * after the database's own clock, so reads and the purge agree on "expired".
   */
  async createPageScrape(tenantId: string, input: PageScrapeInput): Promise<DatasetRow> {
    if (typeof tenantId !== "string" || tenantId.trim().length === 0) {
      throw new Error("DatasetStore requires a nonempty tenant ID");
    }
    const values = jsonItems(input?.rows);
    if (typeof input.name !== "string" || input.name.trim().length === 0) {
      throw new Error("dataset name must be nonempty");
    }
    return this.db.transaction(async (tx) => {
      await this.lockTenant(tx as Db, tenantId);
      const [run] = await tx.insert(runs).values({
        tenantId, kind: PAGE_SCRAPE_RUN_KIND, status: "succeeded",
        input: { sourceUrl: input.sourceUrl, title: input.title, kind: input.kind },
        startedAt: sql`now()`, finishedAt: sql`now()`,
      }).returning({ id: runs.id });
      const [dataset] = await tx.insert(datasets).values({
        tenantId, name: input.name, runId: run!.id, itemCount: values.length,
        expiresAt: sql`now() + make_interval(secs => ${PAGE_SCRAPE_TTL_MS / 1000})`,
      }).returning();
      for (let offset = 0; offset < values.length; offset += 1000) {
        await tx.insert(datasetItems).values(values.slice(offset, offset + 1000).map((data, index) =>
          ({ tenantId, datasetId: dataset!.id, seq: offset + index + 1, data: sql`${data}::jsonb` })));
      }
      await tx.update(runs).set({ datasetId: dataset!.id })
        .where(and(eq(runs.tenantId, tenantId), eq(runs.id, run!.id)));
      return dataset!;
    });
  }

  /**
   * System retention: hard-delete every expired dataset across tenants. Deleting
   * the owning run cascades to the dataset and its items. Returns datasets removed.
   */
  async purgeExpired(): Promise<number> {
    const deleted = await this.db.delete(runs).where(sql`${runs.id} IN (SELECT ${datasets.runId} FROM ${datasets}
      WHERE ${datasets.expiresAt} IS NOT NULL AND ${datasets.expiresAt} <= now())`).returning({ id: runs.id });
    return deleted.length;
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

/** Process-owned retention sweep for expiring datasets (page scrapes keep 72 hours). */

export const DATASET_RETENTION_INTERVAL_MS = 60 * 60 * 1000;

export interface DatasetRetentionOptions {
  store: Pick<DatasetStore, "purgeExpired">;
  onError?: (error: unknown) => void | Promise<void>;
  log?: (message: string) => void;
}

/** Sweeps once at start, then on every interval; reads already hide expired rows. */
export class DatasetRetention {
  private readonly store: DatasetRetentionOptions["store"];
  private readonly onError: NonNullable<DatasetRetentionOptions["onError"]>;
  private readonly log: NonNullable<DatasetRetentionOptions["log"]>;
  private timer: ReturnType<typeof setInterval> | undefined;
  private activeTick: Promise<unknown> | undefined;

  constructor(options: DatasetRetentionOptions) {
    this.store = options.store;
    this.onError = options.onError ?? ((error) => console.error("HyperCrawl retention sweep failed", error));
    this.log = options.log ?? ((message) => console.log(message));
  }

  async tick(): Promise<number> {
    const deleted = await this.store.purgeExpired();
    this.log(`HyperCrawl retention: deleted ${deleted} expired page-scrape datasets`);
    return deleted;
  }

  private runTick(): void {
    if (this.activeTick) return;
    this.activeTick = this.tick().catch(async (error) => {
      try { await this.onError(error); } catch { console.error("HyperCrawl retention error reporter failed"); }
    }).finally(() => { this.activeTick = undefined; });
  }

  start(intervalMs = DATASET_RETENTION_INTERVAL_MS): void {
    if (this.timer) return;
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647)
      throw new Error("retention interval must be a supported positive integer");
    this.timer = setInterval(() => this.runTick(), intervalMs);
    this.timer.unref?.();
    this.runTick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async stopAndWait(): Promise<void> { this.stop(); await this.activeTick; }
}
