/**
 * The request log store: append one row per routed request, read the recent
 * rows per candidate for a key. MemoryRouteLogStore is for tests and
 * single-process use; PostgresRouteLogStore (pg-store.ts) is the shared one.
 */
import type { RouteKey, RouteRecord } from "./types.js";

export interface RouteLogStore {
  append(tenantId: string, record: RouteRecord): Promise<void>;
  /** The newest `perCandidate` rows of each candidate for `key`, newest first. */
  recent(tenantId: string, key: RouteKey, perCandidate: number): Promise<RouteRecord[]>;
  /** Delete the tenant's rows older than `beforeMs` (epoch ms). Returns how many were deleted. */
  prune?(tenantId: string, beforeMs: number): Promise<number>;
}

export const sameKey = (a: RouteKey, b: RouteKey) =>
  a.host === b.host && a.pathTemplate === b.pathTemplate && a.intent === b.intent;

/** Keep only the newest n rows per candidate of rows already sorted newest first. */
export function capPerCandidate(rows: RouteRecord[], n: number): RouteRecord[] {
  const seen = new Map<string, number>();
  return rows.filter((r) => {
    const c = seen.get(r.candidateId) ?? 0;
    seen.set(r.candidateId, c + 1);
    return c < n;
  });
}

interface MemoryRow { tenantId: string; bucket: string; record: RouteRecord }

const bucketOf = (tenantId: string, key: RouteKey) => `${tenantId}\u0000${key.host}\u0000${key.pathTemplate}\u0000${key.intent}`;

export class MemoryRouteLogStore implements RouteLogStore {
  /** Every row in append order (the cap evicts from the front). */
  private rows: MemoryRow[] = [];
  /** Rows per (tenant, key) in append order, so recent() does not scan every row. */
  private buckets = new Map<string, RouteRecord[]>();
  private readonly maxRecords: number;

  constructor(opts: { maxRecords?: number } = {}) {
    this.maxRecords = Math.max(1, opts.maxRecords ?? 100_000);
  }

  async append(tenantId: string, record: RouteRecord): Promise<void> {
    const bucket = bucketOf(tenantId, record.features);
    this.rows.push({ tenantId, bucket, record });
    let list = this.buckets.get(bucket);
    if (!list) this.buckets.set(bucket, (list = []));
    list.push(record);
    if (this.rows.length > this.maxRecords) {
      for (const old of this.rows.splice(0, this.rows.length - this.maxRecords)) {
        // The oldest appended row is the first of its bucket.
        const b = this.buckets.get(old.bucket)!;
        b.shift();
        if (b.length === 0) this.buckets.delete(old.bucket);
      }
    }
  }

  async recent(tenantId: string, key: RouteKey, perCandidate: number): Promise<RouteRecord[]> {
    // Appends are in time order; reverse for newest first (stable on equal `at`).
    const mine = [...(this.buckets.get(bucketOf(tenantId, key)) ?? [])].reverse();
    mine.sort((a, b) => b.at - a.at);
    return capPerCandidate(mine, perCandidate);
  }

  async prune(tenantId: string, beforeMs: number): Promise<number> {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => r.tenantId !== tenantId || r.record.at >= beforeMs);
    const removed = before - this.rows.length;
    if (removed > 0) {
      this.buckets.clear();
      for (const r of this.rows) {
        let list = this.buckets.get(r.bucket);
        if (!list) this.buckets.set(r.bucket, (list = []));
        list.push(r.record);
      }
    }
    return removed;
  }

  /** Every row of a tenant, oldest first (tests and offline evaluation). */
  all(tenantId: string): RouteRecord[] {
    return this.rows.filter((r) => r.tenantId === tenantId).map((r) => r.record);
  }
}
