/**
 * Idempotency receipts for Instagram actions (instagram_action_receipts). The
 * caller's Idempotency-Key is unique per tenant: the first request reserves it
 * as `pending`, the outcome is written back with `finish`, and every repeat
 * reads the stored response instead of acting again. Runs as the RLS-bound app
 * role per call (tenant-db.ts); every query also filters tenant_id explicitly.
 */

import { and, count, eq, gte } from "@hypercrawl/db/orm";
import { instagramActionReceipts, type Db, type InstagramActionReceiptRow } from "@hypercrawl/db";

import { inTenant } from "./tenant-db.js";

export type ActionReceipt = InstagramActionReceiptRow;

export class InstagramReceiptStore {
  constructor(private _db?: Db) {}
  private scope<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
    return inTenant(this._db, tenantId, fn);
  }

  async get(tenantId: string, key: string): Promise<ActionReceipt | null> {
    return this.scope(tenantId, async (db) => {
      const rows = await db.select().from(instagramActionReceipts).where(and(
        eq(instagramActionReceipts.tenantId, tenantId), eq(instagramActionReceipts.idempotencyKey, key)));
      return rows[0] ?? null;
    });
  }

  /** Claim the key as pending. False when it already exists (a concurrent or repeat request). */
  async reserve(input: {
    tenantId: string; accountId: string; key: string; requestHash: string; action: string; target: string;
  }): Promise<boolean> {
    return this.scope(input.tenantId, async (db) => {
      const rows = await db.insert(instagramActionReceipts).values({
        tenantId: input.tenantId, accountId: input.accountId, idempotencyKey: input.key,
        requestHash: input.requestHash, action: input.action, target: input.target,
      }).onConflictDoNothing().returning({ id: instagramActionReceipts.id });
      return rows.length === 1;
    });
  }

  /** Write the final outcome and the response every repeat of this key returns. */
  async finish(tenantId: string, key: string, out: { status: string; code?: string; response: unknown }): Promise<void> {
    return this.scope(tenantId, async (db) => {
      await db.update(instagramActionReceipts)
        .set({ status: out.status, code: out.code ?? null, response: out.response })
        .where(and(eq(instagramActionReceipts.tenantId, tenantId), eq(instagramActionReceipts.idempotencyKey, key)));
    });
  }

  /**
   * Drop a key that is still `pending` because the action was refused before
   * anything reached Instagram (busy, cooling, logged out), so a retry with
   * the same key can run. A finished key is never released. Returns rows removed.
   */
  async release(tenantId: string, key: string): Promise<number> {
    return this.scope(tenantId, async (db) => {
      const rows = await db.delete(instagramActionReceipts).where(and(
        eq(instagramActionReceipts.tenantId, tenantId), eq(instagramActionReceipts.idempotencyKey, key),
        eq(instagramActionReceipts.status, "pending"))).returning({ id: instagramActionReceipts.id });
      return rows.length;
    });
  }

  /** Actions attempted as this account since `since` (the daily backstop). */
  async countSince(tenantId: string, accountId: string, since: Date): Promise<number> {
    return this.scope(tenantId, async (db) => {
      const [row] = await db.select({ n: count() }).from(instagramActionReceipts).where(and(
        eq(instagramActionReceipts.tenantId, tenantId), eq(instagramActionReceipts.accountId, accountId),
        gte(instagramActionReceipts.createdAt, since)));
      return row?.n ?? 0;
    });
  }
}
