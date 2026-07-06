/**
 * Per-tenant crawl-snapshot store — the persistence half of hypercrawl_crawl_site's
 * stateful change tracking (2026-07-06 design spec). One row per (tenant, stream):
 * the LATEST {url: hash} baseline. The diff runs in @hypercrawl/core's pure
 * functions; this store only loads/saves the map.
 *
 * Backed by @hypercrawl/db's SERVICE client (BYPASSRLS) like SessionStore;
 * tenant isolation is enforced in code by filtering tenant_id explicitly.
 */

import { and, eq } from "drizzle-orm";
import { getDb, crawlSnapshots, type Db } from "@hypercrawl/db";

export interface CrawlSnapshot {
  streamKey: string;
  intent: "markdown" | "data";
  seedUrl: string;
  hashes: Record<string, string>;
  updatedAt: Date;
}

export class SnapshotStore {
  private _db: Db | undefined;

  /**
   * @param db Service-role drizzle client. When omitted, the lazy service
   *   client (getDb()) is resolved on FIRST METHOD CALL — never at
   *   construction. Tests inject a client bound to an ephemeral Postgres.
   */
  constructor(db?: Db) {
    this._db = db;
  }

  private get db(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  /** The stream's stored baseline, or null when the stream has none yet. */
  async loadSnapshot(tenantId: string, streamKey: string): Promise<CrawlSnapshot | null> {
    const rows = await this.db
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
  }

  /** Insert-or-replace the stream's baseline (one baseline per stream). */
  async saveSnapshot(tenantId: string, snap: Omit<CrawlSnapshot, "updatedAt">): Promise<void> {
    const pageCount = Object.keys(snap.hashes).length;
    await this.db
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
  }
}
