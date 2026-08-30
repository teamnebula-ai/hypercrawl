/**
 * HyperCrawl Service Database Client
 *
 * Exports the SERVICE-ROLE database connection and the injectable Db type.
 *
 *   getDb() — BYPASSRLS connection (hypercrawl_service role), LAZILY created
 *   Db      — injectable type accepted by repository functions
 *
 * WHO uses this file:
 *   - Background jobs
 *   - Migration / seed scripts
 *   - Repository function default parameters (the registry store)
 *
 * WHO does NOT use this file:
 *   - Request-scoped, single-tenant handlers → use withTenantContext()
 *
 * NEVER pass the service db into a function that serves a single tenant's
 * request. That bypasses RLS and leaks cross-tenant data.
 *
 * LAZY INITIALIZATION
 * -------------------
 * The drizzle client and its pg pool are created on FIRST USE (getDb()), not at
 * module import. A missing DATABASE_URL therefore only throws when the database
 * is actually touched — so importing this package transitively (e.g. the CLI
 * `doctor` / `--help` paths, which pull in the registry) does NOT require a
 * database to be configured.
 */

import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";
import { isSupabaseConnectionString } from "./connection";

type Schema = typeof schema;

/**
 * Injectable DB type for repositories.
 *
 * Every repository function should accept `dbOrTx: Db = getDb()` so the same
 * function works in two contexts without duplication:
 *
 *   Background job → called without argument, uses service db (BYPASSRLS)
 *   Request handler → called with the `tx` from withTenantContext(), RLS-constrained
 */
export type Db = NodePgDatabase<Schema>;

let _db: Db | null = null;

/** True when the connection string points at a managed/pooled Postgres needing SSL. */
/**
 * Service-role Drizzle client (BYPASSRLS), created on first use and memoized.
 *
 * @throws if DATABASE_URL is unset — but only WHEN CALLED, never at import.
 */
let _pool: Pool | null = null;

export const DEFAULT_DATABASE_CONNECTION_TIMEOUT_MS = 10_000;
export const DEFAULT_DATABASE_STATEMENT_TIMEOUT_MS = 30_000;
export const DEFAULT_DATABASE_QUERY_TIMEOUT_MS = 35_000;

function positiveMilliseconds(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Bound pool acquisition and SQL execution so background jobs cannot hold a worker forever. */
export function databasePoolTimeouts(env: NodeJS.ProcessEnv = process.env): {
  connectionTimeoutMillis: number;
  statement_timeout: number;
  query_timeout: number;
} {
  return {
    connectionTimeoutMillis: positiveMilliseconds(
      env.DATABASE_CONNECTION_TIMEOUT_MS,
      DEFAULT_DATABASE_CONNECTION_TIMEOUT_MS,
    ),
    statement_timeout: positiveMilliseconds(
      env.DATABASE_STATEMENT_TIMEOUT_MS,
      DEFAULT_DATABASE_STATEMENT_TIMEOUT_MS,
    ),
    query_timeout: positiveMilliseconds(
      env.DATABASE_QUERY_TIMEOUT_MS,
      DEFAULT_DATABASE_QUERY_TIMEOUT_MS,
    ),
  };
}

export function getDb(): Db {
  if (_db) return _db;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL environment variable is required");
  }
  _pool = new Pool({
    connectionString,
    ...databasePoolTimeouts(process.env),
    ssl: isSupabaseConnectionString(connectionString)
      ? { rejectUnauthorized: false }
      : undefined,
  });
  _db = drizzle({ client: _pool, schema });
  return _db;
}

/**
 * Close the service pool and reset the memoized client. Primarily for tests so
 * an ephemeral-Postgres pool doesn't outlive its container (and emit
 * "terminating connection" noise at teardown). A no-op when nothing is open.
 */
export async function closeDb(): Promise<void> {
  const pool = _pool;
  _pool = null;
  _db = null;
  if (pool) await pool.end();
}
