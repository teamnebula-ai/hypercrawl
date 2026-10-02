/**
 * apply-rls.ts
 *
 * Applies drizzle/rls_bootstrap.sql — the per-environment setup for
 * RLS roles, grants, the current_tenant_id() helper, and column-level revokes
 * for sensitive credentials (sessions.storage_state_encrypted, api_keys.key_hash).
 *
 * For a fresh dedicated HyperCrawl database, run from the repository root:
 *
 *   npm run db:rls-bootstrap --workspace @hypercrawl/db
 *   npm run db:migrate --workspace @hypercrawl/db
 *   psql -X "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/db/drizzle/0004_hypercrawl_schema.sql
 *   npm run db:rls-bootstrap --workspace @hypercrawl/db
 *
 * First bootstrap: roles + helper for migration policies. The Drizzle journal
 * covers 0000-0003; apply 0004 explicitly to move tables to `hypercrawl`, then
 * bootstrap again for table grants and credential-column restrictions.
 * Do not apply historical migrations to an occupied host database; see README.
 *
 * Safe to re-run: all statements are idempotent.
 *
 * The script connects as the DATABASE_URL administrator, which needs CREATE ROLE
 * and superuser authority to create the current BYPASSRLS role.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { isSupabaseConnectionString } from "../src/connection";

const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error("ERROR: DATABASE_URL is not set.");
  process.exit(1);
}

async function main(): Promise<void> {
  // Resolve relative to THIS file so it works regardless of CWD.
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const sqlPath = resolve(__dirname, "..", "drizzle", "rls_bootstrap.sql");

  let sqlContent: string;
  try {
    sqlContent = readFileSync(sqlPath, "utf8");
  } catch {
    console.error(`ERROR: Could not read ${sqlPath}`);
    process.exit(1);
  }

  const client = new Client({
    connectionString: DATABASE_URL,
    ssl: isSupabaseConnectionString(DATABASE_URL)
      ? { rejectUnauthorized: false }
      : undefined,
  });

  try {
    await client.connect();
    console.log("Connected to database. Applying RLS bootstrap…");

    await client.query(sqlContent);

    console.log("RLS bootstrap complete.");
    console.log("");
    console.log("Next steps:");
    console.log("  1. Create a DB login for each role (once per environment):");
    console.log("     ALTER ROLE hypercrawl_service LOGIN PASSWORD '<strong-password>';");
    console.log("     ALTER ROLE hypercrawl_app     LOGIN PASSWORD '<strong-password>';");
    console.log("  2. Set APP_DATABASE_URL using hypercrawl_app credentials:");
    console.log("     APP_DATABASE_URL=postgres://hypercrawl_app:<pw>@<host>/<db>");
    console.log("  3. Request handlers MUST call withTenantContext(tenantId, ...)");
    console.log("     before any query — see src/app-client.ts");
  } catch (err) {
    console.error("ERROR applying RLS setup:", err);
    process.exit(1);
  } finally {
    await client.end();
  }
}

main();
