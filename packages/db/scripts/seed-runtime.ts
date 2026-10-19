import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Pool } from "pg";
import type { PoolClient } from "pg";
import { isSupabaseConnectionString } from "../src/connection.js";

export interface RuntimeSeedOptions {
  tenantId: string;
  bootstrapFirebaseUid?: string;
}

class RuntimeSeedError extends Error {}

function requireNonempty(value: string | undefined, setting: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RuntimeSeedError(`${setting} must be a nonempty string`);
  }
}

/**
 * Seed through an administrator pool or an idle, connected client. The caller
 * owns that connection's lifecycle; a pool gets a dedicated transaction client.
 * Existing records keep their fields, and user tenant mappings cannot change.
 */
export async function seedRuntime(
  admin: Pool | Client | PoolClient,
  options: RuntimeSeedOptions,
): Promise<void> {
  // Capture primitives before a pool wait can let the caller mutate its input.
  const { tenantId, bootstrapFirebaseUid } = options;
  requireNonempty(tenantId, "HYPERCRAWL_TENANT_ID");
  if (bootstrapFirebaseUid !== undefined) {
    requireNonempty(bootstrapFirebaseUid, "HYPERCRAWL_BOOTSTRAP_FIREBASE_UID");
  }
  const snapshot = { tenantId, bootstrapFirebaseUid };
  if (admin instanceof Pool) {
    const client = await admin.connect();
    try {
      await seedWithClient(client, snapshot);
    } finally {
      client.release();
    }
  } else {
    await seedWithClient(admin, snapshot);
  }
}

async function seedWithClient(
  client: Client | PoolClient,
  { tenantId, bootstrapFirebaseUid }: RuntimeSeedOptions,
): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query(
      `INSERT INTO hypercrawl.tenants (id, name, slug)
       VALUES ($1, $1, 'tenant-' || $1) ON CONFLICT (id) DO NOTHING`,
      [tenantId],
    );
    const tenant = await client.query<{ deleted_at: Date | null }>(
      "SELECT deleted_at FROM hypercrawl.tenants WHERE id = $1 FOR UPDATE", [tenantId],
    );
    if (tenant.rows.length !== 1) throw new RuntimeSeedError("Target tenant is unavailable");
    if (tenant.rows[0]!.deleted_at !== null) {
      throw new RuntimeSeedError("Target tenant is soft-deleted");
    }
    if (bootstrapFirebaseUid !== undefined) {
      // A concurrent insert for this UID waits for the unique-index owner. The
      // following SELECT then checks that committed mapping without overwriting it.
      await client.query(
        `INSERT INTO hypercrawl.users (id, email, active_tenant_id)
         VALUES ($1, 'bootstrap-' || md5($1) || '@firebase.invalid', $2)
         ON CONFLICT (id) DO NOTHING`,
        [bootstrapFirebaseUid, tenantId],
      );
      const user = await client.query<{ active_tenant_id: string | null }>(
        "SELECT active_tenant_id FROM hypercrawl.users WHERE id = $1 FOR UPDATE",
        [bootstrapFirebaseUid],
      );
      if (user.rows.length !== 1 || user.rows[0]!.active_tenant_id !== tenantId) {
        throw new RuntimeSeedError("Bootstrap user already has a different active tenant");
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  const tenantId = process.env.HYPERCRAWL_TENANT_ID;
  requireNonempty(databaseUrl, "DATABASE_URL");
  requireNonempty(tenantId, "HYPERCRAWL_TENANT_ID");
  const bootstrapFirebaseUid = process.env.HYPERCRAWL_BOOTSTRAP_FIREBASE_UID || undefined;
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: isSupabaseConnectionString(databaseUrl) ? { rejectUnauthorized: false } : undefined,
  });
  try {
    await seedRuntime(pool, { tenantId, bootstrapFirebaseUid });
    console.log("Runtime database seed complete.");
  } finally {
    await pool.end();
  }
}

// Importing the helper cannot start a connection or read deployment credentials.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    // Driver errors can include connection credentials or SQL values. Print only
    // the helper's fixed diagnostics; callers still receive original exceptions.
    console.error(`ERROR: ${error instanceof RuntimeSeedError
      ? error.message : "Runtime database seeding failed"}`);
    process.exitCode = 1;
  });
}
