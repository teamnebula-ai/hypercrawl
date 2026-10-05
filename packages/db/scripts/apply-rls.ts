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
 *   npm run db:rls-bootstrap --workspace @hypercrawl/db
 *
 * First bootstrap: roles + helper for migration policies. The Drizzle journal
 * includes 0004, which moves tables to `hypercrawl`. Bootstrap again for table
 * grants and credential-column restrictions.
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
    console.log("  1. Keep hypercrawl_service and hypercrawl_app as NOLOGIN roles.");
    console.log("  2. Grant both roles to a restricted runtime login:");
    console.log("     GRANT hypercrawl_service, hypercrawl_app TO <runtime-login>;");
    console.log("     The runtime login needs NOSUPERUSER, NOBYPASSRLS, NOINHERIT,");
    console.log("     NOCREATEDB and NOCREATEROLE. See deploy/gcp/README.md.");
    console.log("  3. Set DATABASE_URL and APP_DATABASE_URL to that runtime login.");
    console.log("     Workers assume hypercrawl_service; request handlers call");
    console.log("     withTenantContext(tenantId, ...) before queries.");
  } catch (err) {
    console.error("ERROR applying RLS setup:", err);
    process.exit(1);
  } finally {
    await client.end();
  }
}

main();
