/**
 * Durable receipts for action scripts (P7.3): the runtime's idempotency records in
 * hypercrawl.script_action_receipts (db migration 0028, FORCE RLS), so a confirm
 * replay after a restart, or on another replica, finds the earlier claim instead of
 * acting again. Each call runs in the tenant's RLS context; the runtime's scope is
 * the tenant id.
 */
import type { SQL } from "drizzle-orm";
import { sql } from "@hypercrawl/db/orm";
import { appDatabaseUrl, withTenantContext, type Db } from "@hypercrawl/db";
import { PostgresIdempotencyStore, type IdempotencyStore, type Queryable } from "@hypercrawl/scripts";

/** Runs `fn` with a query handle confined to `tenant`. */
export type TenantQueryRunner = <T>(tenant: string, fn: (q: Queryable) => Promise<T>) => Promise<T>;

/** `$1`-style text and values as one drizzle SQL (values stay bound parameters). */
function boundSql(text: string, values: unknown[]): SQL {
  const chunks: SQL[] = [];
  let last = 0;
  for (const m of text.matchAll(/\$(\d+)/g)) {
    chunks.push(sql.raw(text.slice(last, m.index)));
    chunks.push(sql`${values[Number(m[1]) - 1]}`);
    last = m.index! + m[0].length;
  }
  chunks.push(sql.raw(text.slice(last)));
  return sql.join(chunks, sql.raw(""));
}

function queryableOf(tx: Db): Queryable {
  return {
    async query(text, values = []) {
      const result = await tx.execute(boundSql(text, values));
      return { rows: ((result as { rows?: unknown[] }).rows ?? []) as Array<Record<string, unknown>> };
    },
  };
}

export const pgTenantRunner: TenantQueryRunner = (tenant, fn) => withTenantContext(tenant, (tx) => fn(queryableOf(tx)));

/** An IdempotencyStore whose every call runs inside the scope's (tenant's) context. */
export function tenantReceiptStore(run: TenantQueryRunner): IdempotencyStore {
  return {
    get: (scope, key) => run(scope, (q) => new PostgresIdempotencyStore(q).get(scope, key)),
    claim: (req) => run(req.scope, (q) => new PostgresIdempotencyStore(q).claim(req)),
    settle: (scope, key, status, result) => run(scope, (q) => new PostgresIdempotencyStore(q).settle(scope, key, status, result)),
    release: (scope, key) => run(scope, (q) => new PostgresIdempotencyStore(q).release(scope, key)),
  };
}

/** The server's receipt store: Postgres whenever a database is configured, else undefined (process memory). */
export function defaultScriptReceiptStore(env: NodeJS.ProcessEnv = process.env): IdempotencyStore | undefined {
  return appDatabaseUrl(env) ? tenantReceiptStore(pgTenantRunner) : undefined;
}
