/**
 * HyperCrawl Application Database Client
 *
 * Exports ONLY withTenantContext() — the mandatory wrapper for all
 * request-scoped, single-tenant database access. This file intentionally
 * does NOT export the service `db`.
 *
 * If you find yourself wanting to import the service db in a request handler,
 * that is a bug. Use withTenantContext() and pass the tx to repository
 * functions.
 *
 * HOW IT WORKS:
 *   1. Opens a transaction and assumes hypercrawl_app with SET LOCAL ROLE
 *   2. Sets app.current_tenant_id = tenantId scoped to the transaction (is_local=true)
 *   3. Passes the constrained tx to your callback
 *   4. Restores the connection role and tenant context on commit/rollback
 *
 * LAZY: the app drizzle client + pool are created on first call, NOT at import.
 * A missing APP_DATABASE_URL / DATABASE_URL only throws when withTenantContext()
 * is actually invoked.
 */

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { nodePgDrizzle } from "./orm.js";
import { Pool } from "pg";
import { sql } from "./orm.js";
import * as schema from "./schema";
import type { Db } from "./client";
import { pgTlsConfig } from "./tls";

type Schema = typeof schema;

let _appDb: NodePgDatabase<Schema> | null = null;
let _appPool: Pool | null = null;

/**
 * The database the app (RLS) client connects to: APP_DATABASE_URL, else DATABASE_URL
 * (blank values count as unset). Callers that pick Postgres-or-memory for state kept
 * through withTenantContext (script receipts, the request log) use this same rule.
 */
export function appDatabaseUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.APP_DATABASE_URL?.trim() || env.DATABASE_URL?.trim() || undefined;
}

function getAppDb(): NodePgDatabase<Schema> {
  if (_appDb) return _appDb;
  const connStr = appDatabaseUrl();
  if (!connStr) {
    throw new Error("APP_DATABASE_URL or DATABASE_URL environment variable is required");
  }
  _appPool = new Pool(pgTlsConfig(connStr));
  _appDb = nodePgDrizzle()({ client: _appPool, schema });
  return _appDb;
}

/** Close the app pool and reset the memoized client (test teardown helper). */
export async function closeAppDb(): Promise<void> {
  const pool = _appPool;
  _appPool = null;
  _appDb = null;
  if (pool) await pool.end();
}

/**
 * Run fn inside an RLS-constrained transaction scoped to tenantId.
 *
 * All queries executed through the provided tx will be filtered by the
 * hypercrawl_app RLS policies — only rows belonging to tenantId are visible.
 *
 * @throws if tenantId is empty (fail-closed: never silently returns all rows)
 */
export async function withTenantContext<T>(
  tenantId: string,
  fn: (tx: Db) => Promise<T>
): Promise<T> {
  if (typeof tenantId !== "string" || tenantId.trim().length === 0) {
    throw new Error("withTenantContext: tenantId must be a non-empty string");
  }

  return getAppDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE hypercrawl_app`);
    await tx.execute(sql`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`);
    return fn(tx as unknown as Db);
  });
}
