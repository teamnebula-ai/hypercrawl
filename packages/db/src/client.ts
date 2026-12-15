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

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { nodePgDrizzle } from "./orm.js";
import { Pool } from "pg";
import * as schema from "./schema";
import { pgTlsConfig } from "./tls";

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

export function serviceConnectionConfig(connectionString: string): { connectionString: string; options: string } {
  const requiredRole = "-c role=hypercrawl_service";
  let uri: URL;
  try {
    uri = new URL(connectionString);
  } catch {
    if (!connectionString.includes("?")) return { connectionString, options: requiredRole };
    throw new Error("DATABASE_URL contains unsupported startup options");
  }
  // Neon pooler endpoints reject all startup `options`, including the role
  // setting that keeps the service client inside its BYPASSRLS role. Use the
  // matching direct endpoint for this one service pool; request-scoped access
  // continues to use the pooled app client and SET LOCAL ROLE boundary.
  if (uri.hostname.endsWith(".neon.tech") && uri.hostname.includes("-pooler.")) {
    uri.hostname = uri.hostname.replace("-pooler.", ".");
  }
  const values = uri.searchParams.getAll("options");
  if (values.length === 0) return { connectionString: uri.toString(), options: requiredRole };
  const existing = values[0]!;
  const trailingEscapes = existing.match(/\\+$/)?.[0].length ?? 0;
  if (values.length !== 1 || existing.includes("\0") || trailingEscapes % 2 !== 0) {
    throw new Error("DATABASE_URL contains unsupported startup options");
  }
  // pg lets URI options override Pool options. Move them into one explicit
  // setting and put our role last, retaining provider startup configuration.
  uri.searchParams.delete("options");
  return {
    connectionString: uri.toString(),
    options: existing ? `${existing} ${requiredRole}` : requiredRole,
  };
}

export function getDb(): Db {
  if (_db) return _db;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL environment variable is required");
  }
  const service = serviceConnectionConfig(connectionString);
  const tls = pgTlsConfig(service.connectionString);
  _pool = new Pool({ ...service, connectionString: tls.connectionString, ssl: tls.ssl });
  _db = nodePgDrizzle()({ client: _pool, schema });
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
