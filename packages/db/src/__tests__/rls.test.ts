/**
 * Cross-tenant isolation test — runs against an EPHEMERAL Postgres (testcontainers).
 *
 * Proves the RLS bootstrap actually isolates tenants:
 *   - tenant A's RLS-scoped queries see only A's rows (B invisible), and vice versa
 *   - withTenantContext('') fails closed (throws) on empty tenant context
 *   - the column REVOKEs on sessions.storage_state_encrypted and api_keys.key_hash
 *     deny the app role even within its own tenant
 *
 * How RLS is made to apply: the container's default user is a superuser, which
 * BYPASSes RLS. Inside a transaction we `SET LOCAL ROLE hypercrawl_app` (a
 * NOBYPASSRLS, non-owner role) so policies are evaluated, then set the tenant
 * GUC with set_config(..., is_local => true).
 *
 * Setup order: the bootstrap is run BEFORE the migration (so the roles the
 * migration's CREATE POLICY ... TO hypercrawl_app reference already exist),
 * then the migration creates the tables, then the bootstrap runs AGAIN so its
 * IF EXISTS-guarded column REVOKEs fire against the now-present tables. The
 * bootstrap is idempotent, so the double run is safe.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
// Type-only import: erased at compile time so loading this suite does NOT import
// @testcontainers/postgresql. Its bundled undici crashes at import on some Node
// versions (headless autoloop box: `webidl.util.markAsUncloneable is not a
// function`), which would defeat the describe.skipIf(!RUN) gate by dying before
// the gate can skip. The value (PostgreSqlContainer) is dynamically imported in
// the RUN-guarded beforeAll, which only fires where a container runtime exists.
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";

// --- Docker runtime discovery (best effort) -------------------------------
// testcontainers needs DOCKER_HOST. On macOS the daemon is often Colima or
// Docker Desktop, whose sockets aren't at the default /var/run/docker.sock.
// If DOCKER_HOST is unset, probe a few well-known socket locations. Ryuk's
// reaper tries to bind-mount the socket, which fails on Colima — disable it.
if (!process.env.DOCKER_HOST) {
  const candidates = [
    join(homedir(), ".colima/default/docker.sock"),
    join(homedir(), ".docker/run/docker.sock"),
    "/var/run/docker.sock",
  ];
  const found = candidates.find((p) => existsSync(p));
  if (found) {
    process.env.DOCKER_HOST = `unix://${found}`;
    if (found.includes(".colima")) {
      process.env.TESTCONTAINERS_RYUK_DISABLED ??= "true";
    }
  }
}

// The socket probe above sets DOCKER_HOST when a runtime is reachable. Where
// none is (e.g. the headless autoloop box), skip cleanly instead of hard-failing
// in beforeAll — the suite still runs fully on CI/dev where Docker is present.
const RUN = Boolean(process.env.DOCKER_HOST);

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(__dirname, "..", "..");

let container: StartedPostgreSqlContainer;
let admin: Client;

/**
 * Read ALL generated migrations (drizzle/NNNN_*.sql) in order — not just 0000 —
 * so tables added by later migrations (capability_memory, crawl_snapshots, ...)
 * exist in the ephemeral DB. Filenames are zero-padded, so lexicographic sort
 * is migration order (mirrors packages/registry/src/test-helpers.ts).
 */
function readMigrationSql(): string {
  const dir = resolve(PKG_ROOT, "drizzle");
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();
  if (files.length === 0) throw new Error("No NNNN_*.sql migrations found in drizzle/");
  return files
    .map((f) => readFileSync(resolve(dir, f), "utf8"))
    .join("\n--> statement-breakpoint\n");
}

/** Drizzle emits `--> statement-breakpoint` between statements; split on it. */
function splitStatements(sql: string): string[] {
  return sql
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

if (RUN) beforeAll(async () => {
  // Lazy value import (see the type-only import note at the top): load
  // @testcontainers/postgresql only here, guarded by RUN, so an import-time
  // crash can't defeat the env-gated skip.
  const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
  container = await new PostgreSqlContainer("postgres:16").start();
  const uri = container.getConnectionUri();
  process.env.DATABASE_URL = uri;
  process.env.APP_DATABASE_URL = uri;

  admin = new Client({ connectionString: uri });
  await admin.connect();

  // Model an embedding host that already owns colliding public objects. Fresh
  // HyperCrawl migrations must create only in hypercrawl and leave these intact.
  await admin.query(`
    CREATE TABLE public.users (id text PRIMARY KEY, host_value text NOT NULL);
    CREATE TABLE public.tenants (id text PRIMARY KEY, host_value text NOT NULL);
    CREATE TABLE public.api_keys (id text PRIMARY KEY, host_value text NOT NULL);
    CREATE TABLE public.sessions (id text PRIMARY KEY, host_value text NOT NULL);
    CREATE TABLE public.registry_entries (id text PRIMARY KEY, host_value text NOT NULL);
    CREATE TABLE public.capability_memory (id text PRIMARY KEY, host_value text NOT NULL);
    INSERT INTO public.users VALUES ('host-user', 'preserve-me');
    CREATE FUNCTION public.current_tenant_id() RETURNS text
      LANGUAGE sql IMMUTABLE AS 'SELECT ''host-tenant''::text';
  `);

  const bootstrap = readFileSync(resolve(PKG_ROOT, "drizzle", "rls_bootstrap.sql"), "utf8");

  // 1. Run the bootstrap once up front so the roles exist — the generated
  //    migration's CREATE POLICY ... TO "hypercrawl_app" statements reference
  //    the role and would fail otherwise. The column REVOKEs are guarded by
  //    IF EXISTS, so they no-op here (tables don't exist yet). Bootstrap is
  //    fully idempotent, which is exactly why this two-pass approach is safe.
  await admin.query(bootstrap);

  // 2. Apply the generated migration (tables + RLS-enable + policies).
  for (const stmt of splitStatements(readMigrationSql())) {
    await admin.query(stmt);
  }

  // 3. Re-run the bootstrap so the column REVOKEs now fire against the
  //    just-created sessions / api_keys tables.
  await admin.query(bootstrap);

  // Point unqualified test queries at HyperCrawl. Migrations themselves are
  // schema-qualified from 0000 so they cannot bind to host-owned public tables.
  await admin.query("SET search_path TO hypercrawl, public");

  // 3. Seed two tenants (A, B), each with a registry entry, an api key, a session.
  //    Done as superuser (BYPASSRLS) so seeding is not blocked by policies.
  for (const t of ["A", "B"] as const) {
    await admin.query(`INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $3)`, [
      t,
      `Tenant ${t}`,
      `tenant-${t.toLowerCase()}`,
    ]);
    await admin.query(`INSERT INTO users (id, email, active_tenant_id) VALUES ($1, $2, $3)`, [
      `user-${t}`,
      `${t.toLowerCase()}@example.com`,
      t,
    ]);
    await admin.query(
      `INSERT INTO registry_entries (tenant_id, domain, url_pattern, data)
         VALUES ($1, $2, $3, $4)`,
      [t, `${t.toLowerCase()}.com`, "/*", JSON.stringify({ seeded: t })]
    );
    await admin.query(
      `INSERT INTO api_keys (key_hash, tenant_id, user_id, name)
         VALUES ($1, $2, $3, $4)`,
      [`hash-${t}`, t, `user-${t}`, `key-${t}`]
    );
    await admin.query(
      `INSERT INTO sessions (tenant_id, domain, storage_state_encrypted)
         VALUES ($1, $2, $3)`,
      [t, `${t.toLowerCase()}.com`, Buffer.from(`ciphertext-${t}`)]
    );
  }
}, 180_000);

if (RUN) afterAll(async () => {
  const { closeAppDb } = await import("../app-client.js");
  const { closeDb } = await import("../client.js");
  await closeAppDb();
  await closeDb();
  if (admin) await admin.end();
  if (container) await container.stop();
});

describe.skipIf(!RUN)("RLS cross-tenant isolation", () => {
  it("fresh migrations preserve colliding host tables and functions in public", async () => {
    const table = await admin.query<{ host_value: string }>(
      "SELECT host_value FROM public.users WHERE id = 'host-user'"
    );
    const fn = await admin.query<{ tenant: string }>(
      "SELECT public.current_tenant_id() AS tenant"
    );

    expect(table.rows).toEqual([{ host_value: "preserve-me" }]);
    expect(fn.rows).toEqual([{ tenant: "host-tenant" }]);
  });

  /**
   * Run a query as the constrained hypercrawl_app role with a given tenant GUC,
   * inside a single transaction (so SET LOCAL ROLE / GUC are scoped + reset).
   */
  async function asTenant<T>(
    tenantId: string,
    runner: (c: Client) => Promise<T>
  ): Promise<T> {
    await admin.query("BEGIN");
    try {
      await admin.query("SET LOCAL ROLE hypercrawl_app");
      await admin.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
      const result = await runner(admin);
      await admin.query("COMMIT");
      return result;
    } catch (err) {
      await admin.query("ROLLBACK");
      throw err;
    }
  }

  it("tenant A sees only its own registry rows (B invisible)", async () => {
    const rows = await asTenant("A", async (c) => {
      const r = await c.query<{ tenant_id: string; domain: string }>(
        "SELECT tenant_id, domain FROM registry_entries ORDER BY tenant_id"
      );
      return r.rows;
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tenant_id).toBe("A");
    expect(rows[0]!.domain).toBe("a.com");
  });

  it("tenant B sees only its own registry rows (A invisible)", async () => {
    const rows = await asTenant("B", async (c) => {
      const r = await c.query<{ tenant_id: string; domain: string }>(
        "SELECT tenant_id, domain FROM registry_entries ORDER BY tenant_id"
      );
      return r.rows;
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tenant_id).toBe("B");
    expect(rows[0]!.domain).toBe("b.com");
  });

  it("empty tenant context fails closed (withTenantContext throws)", async () => {
    const { withTenantContext } = await import("../app-client.js");
    await expect(
      withTenantContext("", async () => "should-not-run")
    ).rejects.toThrow();
  });

  it("REVOKE blocks reading sessions.storage_state_encrypted from app role", async () => {
    await expect(
      asTenant("A", async (c) => {
        await c.query("SELECT storage_state_encrypted FROM sessions");
      })
    ).rejects.toThrow(/permission denied/i);
  });

  it("REVOKE blocks reading api_keys.key_hash from app role", async () => {
    await expect(
      asTenant("A", async (c) => {
        await c.query("SELECT key_hash FROM api_keys");
      })
    ).rejects.toThrow(/permission denied/i);
  });

  it("app role CAN still read non-revoked api_keys columns within its tenant", async () => {
    const rows = await asTenant("A", async (c) => {
      const r = await c.query<{ name: string; tenant_id: string }>(
        "SELECT name, tenant_id FROM api_keys"
      );
      return r.rows;
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tenant_id).toBe("A");
    expect(rows[0]!.name).toBe("key-A");
  });

  it("tenant A sees only its own crawl_snapshots (B invisible)", async () => {
    await admin.query(
      `INSERT INTO crawl_snapshots (tenant_id, stream_key, intent, seed_url, hashes, page_count)
       VALUES ('A', 'https://a.com/#markdown', 'markdown', 'https://a.com/', '{"https://a.com/":"h1"}', 1),
              ('B', 'https://b.com/#markdown', 'markdown', 'https://b.com/', '{"https://b.com/":"h2"}', 1)`
    );
    const rows = await asTenant("A", async (c) => {
      const r = await c.query<{ tenant_id: string; stream_key: string }>(
        "SELECT tenant_id, stream_key FROM crawl_snapshots"
      );
      return r.rows;
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tenant_id).toBe("A");
    expect(rows[0]!.stream_key).toBe("https://a.com/#markdown");
  });

  it("tenant A sees only its own runs (B invisible)", async () => {
    await admin.query(
      `INSERT INTO runs (tenant_id, kind, input, status)
       VALUES ('A', 'crawl', '{"url":"https://a.com/"}', 'queued'),
              ('B', 'crawl', '{"url":"https://b.com/"}', 'queued')`
    );
    const rows = await asTenant("A", async (c) => {
      const r = await c.query<{ tenant_id: string; kind: string }>(
        "SELECT tenant_id, kind FROM runs"
      );
      return r.rows;
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tenant_id).toBe("A");
    expect(rows[0]!.kind).toBe("crawl");
  });

  it("withTenantContext applies the app role before run-store queries", async () => {
    const { withTenantContext } = await import("../app-client.js");
    const { runs } = await import("../schema.js");
    const rows = await withTenantContext("A", (tx) =>
      tx.select({ tenantId: runs.tenantId }).from(runs)
    );

    expect(rows.map((row) => row.tenantId)).toEqual(["A"]);
  });

  it("getDb connects as the explicit BYPASSRLS service role", async () => {
    const { getDb } = await import("../client.js");
    const result = await getDb().execute<{ currentUser: string }>(
      (await import("drizzle-orm")).sql`SELECT current_user AS "currentUser"`
    );

    expect(result.rows[0]!.currentUser).toBe("hypercrawl_service");
  });

  it("resolves an authenticated user to the stored active tenant", async () => {
    const { resolveUserTenant } = await import("../user-tenant.js");
    expect(await resolveUserTenant("user-A")).toBe("A");
    expect(await resolveUserTenant("missing-user")).toBeNull();
  });

  it("tenant A sees only its own webhook_deliveries (B invisible)", async () => {
    await admin.query(
      `INSERT INTO webhooks (id, tenant_id, event, url, secret)
       VALUES ('11111111-1111-1111-1111-111111111111', 'A', 'run.succeeded', 'https://a.example/hook', 's'),
              ('22222222-2222-2222-2222-222222222222', 'B', 'run.succeeded', 'https://b.example/hook', 's')`
    );
    await admin.query(
      `INSERT INTO webhook_deliveries (tenant_id, webhook_id, status)
       VALUES ('A', '11111111-1111-1111-1111-111111111111', 'pending'),
              ('B', '22222222-2222-2222-2222-222222222222', 'pending')`
    );
    const rows = await asTenant("A", async (c) => {
      const r = await c.query<{ tenant_id: string }>(
        "SELECT tenant_id FROM webhook_deliveries"
      );
      return r.rows;
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tenant_id).toBe("A");
  });
});
