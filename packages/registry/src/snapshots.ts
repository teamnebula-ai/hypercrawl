/**
 * Per-tenant crawl-snapshot store — the persistence half of hypercrawl_crawl_site's
 * stateful change tracking (2026-07-06 design spec). One row per (tenant, stream):
 * the LATEST {url: hash} baseline. The diff runs in @hypercrawl/core's pure
 * functions; this store only loads/saves the map.
 *
 * Runs as the RLS-bound app role inside withTenantContext unless a client is
 * injected (tenant-db.ts); queries also filter tenant_id explicitly.
 */

import { and, desc, eq } from "@hypercrawl/db/orm";
import { crawlSnapshots, type Db } from "@hypercrawl/db";
import { inTenant } from "./tenant-db.js";

export interface CrawlSnapshot {
  streamKey: string;
  intent: "markdown" | "data";
  seedUrl: string;
  hashes: Record<string, string>;
  updatedAt: Date;
}

/** One stream's baseline without its {url: hash} map (for listings). */
export type CrawlSnapshotSummary = Omit<CrawlSnapshot, "hashes"> & { pageCount: number };

export class SnapshotStore {
  private _db: Db | undefined;

  /** @param db Optional client used as-is; omitted -> per-call withTenantContext. */
  constructor(db?: Db) {
    this._db = db;
  }

  private scope<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
    return inTenant(this._db, tenantId, fn);
  }

  async loadSnapshot(tenantId: string, streamKey: string): Promise<CrawlSnapshot | null> {
    return this.scope(tenantId, async (db) => {
      const rows = await db
        .select({
          streamKey: crawlSnapshots.streamKey,
          intent: crawlSnapshots.intent,
          seedUrl: crawlSnapshots.seedUrl,
          hashes: crawlSnapshots.hashes,
          updatedAt: crawlSnapshots.updatedAt,
        })
        .from(crawlSnapshots)
        .where(and(eq(crawlSnapshots.tenantId, tenantId), eq(crawlSnapshots.streamKey, streamKey)))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      return { ...row, intent: row.intent as CrawlSnapshot["intent"] };
    });
  }

  /** Insert-or-replace the stream's baseline (one baseline per stream). */
  async saveSnapshot(tenantId: string, snap: Omit<CrawlSnapshot, "updatedAt">): Promise<void> {
    return this.scope(tenantId, async (db) => {
      const pageCount = Object.keys(snap.hashes).length;
      await db
        .insert(crawlSnapshots)
        .values({
          tenantId,
          streamKey: snap.streamKey,
          intent: snap.intent,
          seedUrl: snap.seedUrl,
          hashes: snap.hashes,
          pageCount,
        })
        .onConflictDoUpdate({
          target: [crawlSnapshots.tenantId, crawlSnapshots.streamKey],
          set: {
            intent: snap.intent,
            seedUrl: snap.seedUrl,
            hashes: snap.hashes,
            pageCount,
            updatedAt: new Date(),
          },
        });
    });
  }

  /** The tenant's tracked streams, most recently updated first, without hash maps. */
  async listSnapshots(tenantId: string): Promise<CrawlSnapshotSummary[]> {
    return this.scope(tenantId, async (db) => {
      const rows = await db
        .select({
          streamKey: crawlSnapshots.streamKey,
          intent: crawlSnapshots.intent,
          seedUrl: crawlSnapshots.seedUrl,
          pageCount: crawlSnapshots.pageCount,
          updatedAt: crawlSnapshots.updatedAt,
        })
        .from(crawlSnapshots)
        .where(eq(crawlSnapshots.tenantId, tenantId))
        .orderBy(desc(crawlSnapshots.updatedAt), desc(crawlSnapshots.streamKey));
      return rows.map((row) => ({ ...row, intent: row.intent as CrawlSnapshot["intent"] }));
    });
  }

  /**
   * Delete exactly one stream's baseline, keyed by (tenant_id, stream_key).
   * Returns the rows removed (0 or 1) so callers can fail loudly on a miss.
   */
  async deleteSnapshot(tenantId: string, streamKey: string): Promise<number> {
    return this.scope(tenantId, async (db) => {
      const removed = await db
        .delete(crawlSnapshots)
        .where(and(eq(crawlSnapshots.tenantId, tenantId), eq(crawlSnapshots.streamKey, streamKey)))
        .returning({ id: crawlSnapshots.id });
      return removed.length;
    });
  }
}
