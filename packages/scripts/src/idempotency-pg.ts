/**
 * Postgres-backed IdempotencyStore over `hypercrawl.script_action_receipts`.
 *
 * The claim is one `INSERT ... ON CONFLICT DO NOTHING` on the unique
 * (tenant_id, idempotency_key) pair, so two replicas racing on the same key get
 * exactly one winner. `scope` is stored as tenant_id.
 *
 * The table comes only from the db package's migration 0028 (tenant FK, FORCE RLS);
 * this package ships no DDL. Under the app role, give the store a client whose
 * tenant context (app.current_tenant_id) equals `scope`, or RLS refuses the rows.
 */
import type { ClaimRequest, ClaimResult, IdempotencyRecord, IdempotencyStatus, IdempotencyStore } from "./idempotency.js";

/** Anything with pg's `query(text, values)` (Pool, Client, PoolClient). */
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export const SCRIPT_RECEIPTS_TABLE = "hypercrawl.script_action_receipts";

function toRecord(row: Record<string, unknown>): IdempotencyRecord {
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
  return {
    scope: String(row.tenant_id),
    key: String(row.idempotency_key),
    scriptId: String(row.script_id),
    scriptVersion: Number(row.script_version),
    status: row.status as IdempotencyStatus,
    ...(row.result === null || row.result === undefined ? {} : { result: row.result }),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

const COLUMNS = "tenant_id, idempotency_key, script_id, script_version, status, result, created_at, updated_at";

export class PostgresIdempotencyStore implements IdempotencyStore {
  constructor(private readonly db: Queryable) {}

  async get(scope: string, key: string): Promise<IdempotencyRecord | null> {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM ${SCRIPT_RECEIPTS_TABLE} WHERE tenant_id = $1 AND idempotency_key = $2`,
      [scope, key],
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  async claim(req: ClaimRequest): Promise<ClaimResult> {
    // A released claim can vanish between the conflicting INSERT and the read: try once more.
    for (let attempt = 0; ; attempt++) {
      const r = await this.claimOnce(req);
      if (r || attempt > 0) {
        if (!r) throw new Error("claim: conflicting record vanished");
        return r;
      }
    }
  }

  private async claimOnce(req: ClaimRequest): Promise<ClaimResult | null> {
    const { rows } = await this.db.query(
      `INSERT INTO ${SCRIPT_RECEIPTS_TABLE} (tenant_id, idempotency_key, script_id, script_version, status)
       VALUES ($1, $2, $3, $4, 'pending')
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [req.scope, req.key, req.scriptId, req.scriptVersion],
    );
    if (rows.length === 1) return { claimed: true };
    const existing = await this.get(req.scope, req.key);
    return existing ? { claimed: false, existing } : null;
  }

  async settle(scope: string, key: string, status: Exclude<IdempotencyStatus, "pending">, result?: unknown): Promise<void> {
    const { rows } = await this.db.query(
      `UPDATE ${SCRIPT_RECEIPTS_TABLE} SET status = $3, result = $4::jsonb, updated_at = now()
       WHERE tenant_id = $1 AND idempotency_key = $2 RETURNING id`,
      [scope, key, status, result === undefined ? null : JSON.stringify(result)],
    );
    if (rows.length !== 1) throw new Error("settle: no claim for this key");
  }

  async release(scope: string, key: string): Promise<void> {
    await this.db.query(
      `DELETE FROM ${SCRIPT_RECEIPTS_TABLE} WHERE tenant_id = $1 AND idempotency_key = $2 AND status = 'pending'`,
      [scope, key],
    );
  }
}
