import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { seedRuntime } from "../../scripts/seed-runtime.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scriptPath = resolve(packageRoot, "scripts/seed-runtime.ts");

// Match the existing ephemeral-Postgres suites, including Colima socket discovery.
if (!process.env.DOCKER_HOST) {
  const socket = [
    join(homedir(), ".colima/default/docker.sock"),
    join(homedir(), ".docker/run/docker.sock"),
    "/var/run/docker.sock",
  ].find(existsSync);
  if (socket) {
    process.env.DOCKER_HOST = `unix://${socket}`;
    if (socket.includes(".colima")) process.env.TESTCONTAINERS_RYUK_DISABLED ??= "true";
  }
}
const runPostgres = (() => {
  try {
    execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      stdio: "ignore", timeout: 2_000,
    });
    return true;
  } catch {
    return false;
  }
})();

describe("runtime seed CLI", () => {
  it("requires an explicit tenant before connecting, without printing the URL", () => {
    const databaseUrl = "postgresql://fixture@127.0.0.1:1/seed-fixture";
    const result = spawnSync(process.execPath, ["--import", "tsx", scriptPath], {
      env: { ...process.env, DATABASE_URL: databaseUrl, HYPERCRAWL_TENANT_ID: "" },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("HYPERCRAWL_TENANT_ID must be a nonempty string");
    expect(result.stderr).not.toContain(databaseUrl);
    expect(result.stdout).toBe("");
  });
});

describe.skipIf(!runPostgres)("runtime seed transactions", () => {
  let container: StartedPostgreSqlContainer;
  let admin: Client;
  let pool: Pool;

  beforeAll(async () => {
    const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
    container = await new PostgreSqlContainer("postgres:16").start();
    const connectionString = container.getConnectionUri();
    admin = new Client({ connectionString });
    pool = new Pool({ connectionString, max: 2 });
    await admin.connect();
    const bootstrap = readFileSync(resolve(packageRoot, "drizzle/rls_bootstrap.sql"), "utf8");
    await admin.query(bootstrap);
    const migrations = readdirSync(resolve(packageRoot, "drizzle"))
      .filter((name) => /^\d{4}_.*\.sql$/.test(name)).sort();
    for (const migration of migrations) {
      const sql = readFileSync(resolve(packageRoot, "drizzle", migration), "utf8");
      for (const statement of sql.split("--> statement-breakpoint").filter((s) => s.trim())) {
        await admin.query(statement);
      }
    }
    await admin.query(bootstrap);
  }, 180_000);

  afterAll(async () => {
    if (pool) await pool.end();
    if (admin) await admin.end();
    if (container) await container.stop();
  });

  beforeEach(async () => {
    await admin.query("TRUNCATE hypercrawl.tenants, hypercrawl.users CASCADE");
  });

  it("creates the tenant and optional synthetic bootstrap user through a connected client", async () => {
    await seedRuntime(admin, { tenantId: "tenant-a", bootstrapFirebaseUid: "firebase-a" });
    const tenant = await admin.query("SELECT * FROM hypercrawl.tenants");
    const user = await admin.query("SELECT * FROM hypercrawl.users");
    expect(tenant.rows).toHaveLength(1);
    expect(tenant.rows[0]).toMatchObject({ id: "tenant-a", slug: "tenant-tenant-a", deleted_at: null });
    expect(user.rows).toHaveLength(1);
    expect(user.rows[0]).toMatchObject({ id: "firebase-a", active_tenant_id: "tenant-a" });
    expect(user.rows[0].email).toMatch(/^bootstrap-[a-f0-9]{32}@firebase\.invalid$/);
  });

  it("seeds only a tenant when no bootstrap user is requested and parameterizes identifiers", async () => {
    const tenantId = "tenant'; DROP TABLE hypercrawl.users; --";
    await seedRuntime(pool, { tenantId });
    expect((await admin.query("SELECT id FROM hypercrawl.tenants")).rows).toEqual([{ id: tenantId }]);
    expect((await admin.query("SELECT id FROM hypercrawl.users")).rows).toEqual([]);
  });

  it("preserves existing tenant and same-tenant user fields on repeated seeds", async () => {
    await seedRuntime(pool, { tenantId: "tenant-a", bootstrapFirebaseUid: "firebase-a" });
    await admin.query(
      "UPDATE hypercrawl.tenants SET name = $1, slug = $2, settings = $3 WHERE id = $4",
      ["Custom tenant", "custom-slug", { retained: true }, "tenant-a"],
    );
    await admin.query(
      "UPDATE hypercrawl.users SET email = $1, name = $2, image_url = $3 WHERE id = $4",
      ["custom@example.invalid", "Custom user", "https://example.invalid/image", "firebase-a"],
    );
    const beforeTenant = (await admin.query("SELECT * FROM hypercrawl.tenants")).rows;
    const beforeUser = (await admin.query("SELECT * FROM hypercrawl.users")).rows;
    await seedRuntime(pool, { tenantId: "tenant-a", bootstrapFirebaseUid: "firebase-a" });
    await seedRuntime(pool, { tenantId: "tenant-a", bootstrapFirebaseUid: "firebase-a" });
    expect((await admin.query("SELECT * FROM hypercrawl.tenants")).rows).toEqual(beforeTenant);
    expect((await admin.query("SELECT * FROM hypercrawl.users")).rows).toEqual(beforeUser);
  });

  it.each(["tenant-a", null])("rejects an existing user mapped to %s and rolls back the new tenant", async (mapping) => {
    await admin.query(
      "INSERT INTO hypercrawl.users (id, email, active_tenant_id) VALUES ($1, $2, $3)",
      ["firebase-a", "existing@example.invalid", mapping],
    );
    const before = (await admin.query("SELECT * FROM hypercrawl.users")).rows;
    await expect(seedRuntime(pool, {
      tenantId: "tenant-b", bootstrapFirebaseUid: "firebase-a",
    })).rejects.toThrow("Bootstrap user already has a different active tenant");
    expect((await admin.query("SELECT * FROM hypercrawl.users")).rows).toEqual(before);
    expect((await admin.query("SELECT * FROM hypercrawl.tenants")).rows).toEqual([]);
  });

  it("rejects a soft-deleted tenant without resurrecting it or creating a user", async () => {
    await admin.query(
      "INSERT INTO hypercrawl.tenants (id, name, slug, deleted_at) VALUES ($1, $2, $3, now())",
      ["tenant-a", "Deleted tenant", "deleted-slug"],
    );
    const before = (await admin.query("SELECT * FROM hypercrawl.tenants")).rows;
    await expect(seedRuntime(pool, {
      tenantId: "tenant-a", bootstrapFirebaseUid: "firebase-a",
    })).rejects.toThrow("Target tenant is soft-deleted");
    expect((await admin.query("SELECT * FROM hypercrawl.tenants")).rows).toEqual(before);
    expect((await admin.query("SELECT * FROM hypercrawl.users")).rows).toEqual([]);
  });

  it("lets one concurrent tenant claim a new user and rolls back the other", async () => {
    const results = await Promise.allSettled(["tenant-a", "tenant-b"].map((tenantId) =>
      seedRuntime(pool, { tenantId, bootstrapFirebaseUid: "firebase-a" }),
    ));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const tenants = (await admin.query("SELECT id FROM hypercrawl.tenants")).rows;
    const users = (await admin.query("SELECT active_tenant_id FROM hypercrawl.users")).rows;
    expect(tenants).toHaveLength(1);
    expect(users).toEqual([{ active_tenant_id: tenants[0].id }]);
    await expect(seedRuntime(pool, {
      tenantId: tenants[0].id === "tenant-a" ? "tenant-b" : "tenant-a",
      bootstrapFirebaseUid: "firebase-a",
    })).rejects.toThrow("Bootstrap user already has a different active tenant");
    expect((await admin.query("SELECT active_tenant_id FROM hypercrawl.users")).rows).toEqual(users);
  });

  it("captures validated tenant and UID before waiting for a pool connection", async () => {
    const singlePool = new Pool({ connectionString: container.getConnectionUri(), max: 1 });
    let held: import("pg").PoolClient | undefined = await singlePool.connect();
    try {
      const options = { tenantId: "seed-original", bootstrapFirebaseUid: "uid-original" };
      const pending = seedRuntime(singlePool, options);
      expect(singlePool.waitingCount).toBe(1);
      options.tenantId = "seed-changed";
      options.bootstrapFirebaseUid = "uid-changed";
      held.release(); held = undefined;
      await pending;
      expect((await admin.query("SELECT id FROM hypercrawl.tenants ORDER BY id")).rows)
        .toEqual([{ id: "seed-original" }]);
      expect((await admin.query("SELECT id, active_tenant_id FROM hypercrawl.users ORDER BY id")).rows)
        .toEqual([{ id: "uid-original", active_tenant_id: "seed-original" }]);
    } finally { held?.release(); await singlePool.end(); }
  });

  it.each(["", "   "])("rejects an empty tenant before beginning a transaction", async (tenantId) => {
    await expect(seedRuntime(admin, { tenantId })).rejects.toThrow("HYPERCRAWL_TENANT_ID must be a nonempty string");
    expect((await admin.query("SELECT id FROM hypercrawl.tenants")).rows).toEqual([]);
  });
});
