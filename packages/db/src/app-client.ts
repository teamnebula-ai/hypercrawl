/**
 * HyperCrawl Application Database Client
 *
 * Exports ONLY withTenantContext() — the mandatory wrapper for all
 * request-scoped, single-tenant database access. This file intentionally
 * does NOT export `db`.
 *
 * If you find yourself wanting to import `db` in a request handler, that is
 * a bug. Use withTenantContext() and pass the tx to repository functions.
 *
 * HOW IT WORKS:
 *   1. Opens a transaction on the RLS-constrained hypercrawl_app connection
 *   2. Sets app.current_tenant_id = tenantId scoped to the transaction (is_local=true)
 *   3. Passes the constrained tx to your callback
 *   4. Clears the session variable automatically on commit/rollback
 */

import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import * as schema from "./schema";
import type { Db } from "./client";

const _appConnStr = process.env.APP_DATABASE_URL ?? process.env.DATABASE_URL;
if (!_appConnStr) {
  throw new Error("APP_DATABASE_URL or DATABASE_URL environment variable is required");
}

const _appIsManagedPg =
  _appConnStr.includes("supabase.com") || _appConnStr.includes("pooler.supabase");

const appDb = drizzle({
  connection: {
    connectionString: _appConnStr,
    ssl: _appIsManagedPg ? { rejectUnauthorized: false } : undefined,
  },
  schema,
});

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
  if (!tenantId) {
    throw new Error("withTenantContext: tenantId must be a non-empty string");
  }

  return appDb.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`);
    return fn(tx as unknown as Db);
  });
}
