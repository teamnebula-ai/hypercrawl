/**
 * HyperCrawl Service Database Client
 *
 * Exports the SERVICE-ROLE database connection and the injectable Db type.
 *
 *   db   — BYPASSRLS connection (hypercrawl_service role)
 *   Db   — injectable type accepted by repository functions
 *
 * WHO uses this file:
 *   - Background jobs
 *   - Migration / seed scripts
 *   - Repository function default parameters
 *
 * WHO does NOT use this file:
 *   - Request-scoped, single-tenant handlers → use withTenantContext()
 *
 * NEVER pass `db` into a function that serves a single tenant's request.
 * That bypasses RLS and leaks cross-tenant data.
 */

import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema";

type Schema = typeof schema;

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL environment variable is required");
}

const isManagedPg =
  process.env.DATABASE_URL.includes("supabase.com") ||
  process.env.DATABASE_URL.includes("pooler.supabase");

/**
 * Injectable DB type for repositories.
 *
 * Every repository function should accept `dbOrTx: Db = db` so the same
 * function works in two contexts without duplication:
 *
 *   Background job → called without argument, uses service `db` (BYPASSRLS)
 *   Request handler → called with the `tx` from withTenantContext(), RLS-constrained
 */
export type Db = NodePgDatabase<Schema>;

/**
 * Service-role Drizzle client.
 * Has BYPASSRLS — no RLS policy evaluation, full cross-tenant access.
 */
export const db = drizzle({
  connection: {
    connectionString: process.env.DATABASE_URL,
    ssl: isManagedPg ? { rejectUnauthorized: false } : undefined,
  },
  schema,
});
