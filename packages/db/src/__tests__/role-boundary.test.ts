import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { sql } from "drizzle-orm";
import { Client, Pool } from "pg";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { closeAppDb, withTenantContext } from "../app-client.js";
import { closeDb, getDb, type Db } from "../client.js";

if (!process.env.DOCKER_HOST) {
  const socket = [join(homedir(), ".colima/default/docker.sock"), join(homedir(), ".docker/run/docker.sock"), "/var/run/docker.sock"].find(existsSync);
  if (socket) {
    process.env.DOCKER_HOST = `unix://${socket}`;
    if (socket.includes(".colima")) process.env.TESTCONTAINERS_RYUK_DISABLED ??= "true";
  }
}

const RUN = Boolean(process.env.DOCKER_HOST);
const migrations = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle");
const login = "hypercrawl_runtime_test";
const savedEnv = { DATABASE_URL: process.env.DATABASE_URL, APP_DATABASE_URL: process.env.APP_DATABASE_URL };
let container: StartedPostgreSqlContainer | undefined;
let admin: Client | undefined;
let runtimeUrl: string;

function restoreEnvironment(): void {
  for (const key of ["DATABASE_URL", "APP_DATABASE_URL"] as const) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

beforeEach(() => {
  if (RUN) {
    process.env.DATABASE_URL = runtimeUrl;
    process.env.APP_DATABASE_URL = runtimeUrl;
  }
});

afterEach(async () => {
  await closeAppDb();
  await closeDb();
  vi.restoreAllMocks();
  restoreEnvironment();
});

describe("tenant context admission", () => {
  it.each(["", "   ", null, undefined])("rejects missing tenant %j before connecting", async (tenant) => {
    delete process.env.DATABASE_URL;
    delete process.env.APP_DATABASE_URL;
    const connect = vi.spyOn(Pool.prototype, "connect");
    const callback = vi.fn();
    await expect(withTenantContext(tenant as string, callback)).rejects.toThrow(/tenantId.*non-empty string/);
    expect(callback).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });
});

if (RUN) beforeAll(async () => {
  const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
  container = await new PostgreSqlContainer("postgres:16").start();
  admin = new Client({ connectionString: container.getConnectionUri() });
  await admin.connect();
  const bootstrap = readFileSync(join(migrations, "rls_bootstrap.sql"), "utf8");
  await admin.query(bootstrap);
  await migrate(drizzle(admin), { migrationsFolder: migrations });
  await admin.query(bootstrap);
  for (const tenant of ["A", "B"]) {
    await admin.query("INSERT INTO hypercrawl.tenants(id, name, slug) VALUES ($1, $1, $1)", [tenant]);
    await admin.query("INSERT INTO hypercrawl.registry_entries(tenant_id, domain, url_pattern, data) VALUES ($1, $2, '/*', '{}')", [tenant, `${tenant.toLowerCase()}.example`]);
  }
  // The fixture admin only migrates/seeds. Runtime assertions authenticate as
  // this LOGIN role; NOINHERIT requires either client to assume its own role.
  const password = randomBytes(24).toString("hex");
  await admin.query(`CREATE ROLE ${login} LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE PASSWORD '${password}'`);
  await admin.query(`GRANT hypercrawl_app, hypercrawl_service TO ${login}`);
  const uri = new URL(container.getConnectionUri());
  uri.username = login;
  uri.password = password;
  runtimeUrl = uri.toString();
}, 180_000);

afterAll(async () => {
  await closeAppDb();
  await closeDb();
  if (admin) await admin.end();
  if (container) await container.stop();
  restoreEnvironment();
});

type Context = { role: string; login: string; tenant: string | null; pid: number };
const contextSql = sql`SELECT current_user AS role, session_user AS login,
  NULLIF(current_setting('app.current_tenant_id', true), '') AS tenant, pg_backend_pid() AS pid`;

async function context(db: Db): Promise<Context> {
  return (await db.execute<Context>(contextSql)).rows[0]!;
}

describe.skipIf(!RUN)("real-login database role boundary", () => {
  it("starts from a restricted shared login without inherited table access", async () => {
    const client = new Client({ connectionString: runtimeUrl });
    try {
      await client.connect();
      expect((await client.query("SELECT current_user AS role, session_user AS login, rolsuper, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = current_user")).rows)
        .toEqual([{ role: login, login, rolsuper: false, rolbypassrls: false, rolinherit: false }]);
      await expect(client.query("SELECT tenant_id FROM hypercrawl.registry_entries"))
        .rejects.toThrow(/permission denied/);
    } finally {
      await client.end();
    }
  });

  it.each(["A", "B"])("assumes app role and isolates tenant %s", async (tenant) => {
    const result = await withTenantContext(tenant, async (tx) => ({
      state: await context(tx),
      rows: (await tx.execute(sql`SELECT tenant_id FROM hypercrawl.registry_entries ORDER BY tenant_id`)).rows,
    }));
    expect(result.state).toMatchObject({ role: "hypercrawl_app", login, tenant });
    expect(result.rows).toEqual([{ tenant_id: tenant }]);
  });

  it("constrains app transactions even when the shared login starts in the service role", async () => {
    const uri = new URL(runtimeUrl);
    uri.searchParams.set("options", "-c role=hypercrawl_service");
    process.env.APP_DATABASE_URL = uri.toString();
    const result = await withTenantContext("A", async (tx) => ({
      state: await context(tx),
      rows: (await tx.execute(sql`SELECT tenant_id FROM hypercrawl.registry_entries ORDER BY tenant_id`)).rows,
    }));
    expect(result.state).toMatchObject({ role: "hypercrawl_app", login, tenant: "A" });
    expect(result.rows).toEqual([{ tenant_id: "A" }]);
  });

  it("restores role and tenant after commit and rollback, then reuses that backend", async () => {
    // Observe actual pool acquisition without replacing the pool, SQL, or login.
    const acquire = vi.spyOn(Pool.prototype, "connect");
    const committed = await withTenantContext("A", context);
    const pool = acquire.mock.contexts[0] as Pool;
    expect(pool).toBeInstanceOf(Pool);
    async function expectRestored(pid: number): Promise<void> {
      const client = await pool.connect();
      try {
        expect((await client.query<Context>("SELECT current_user AS role, session_user AS login, NULLIF(current_setting('app.current_tenant_id', true), '') AS tenant, pg_backend_pid() AS pid")).rows[0])
          .toEqual({ role: login, login, tenant: null, pid });
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE hypercrawl_app");
        expect((await client.query("SELECT tenant_id FROM hypercrawl.registry_entries")).rows).toEqual([]);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    }
    expect(committed).toMatchObject({ role: "hypercrawl_app", login, tenant: "A" });
    await expectRestored(committed.pid);
    let rolledBack: Context | undefined;
    await expect(withTenantContext("B", async (tx) => {
      rolledBack = await context(tx);
      throw new Error("intentional rollback");
    })).rejects.toThrow("intentional rollback");
    expect(rolledBack).toEqual({ role: "hypercrawl_app", login, tenant: "B", pid: committed.pid });
    await expectRestored(committed.pid);
    expect(await withTenantContext("B", context))
      .toEqual({ role: "hypercrawl_app", login, tenant: "B", pid: committed.pid });
  });

  it("assumes service role for workers and can read both tenants without a tenant GUC", async () => {
    expect(await context(getDb())).toMatchObject({ role: "hypercrawl_service", login, tenant: null });
    expect((await getDb().execute(sql`SELECT tenant_id FROM hypercrawl.registry_entries ORDER BY tenant_id`)).rows)
      .toEqual([{ tenant_id: "A" }, { tenant_id: "B" }]);
  });

  it("retains URI startup settings while enforcing the service role", async () => {
    const uri = new URL(runtimeUrl);
    uri.searchParams.set("options", "-c search_path=hypercrawl,public -c statement_timeout=1234 -c role=hypercrawl_app");
    uri.searchParams.set("application_name", "role-boundary-test");
    process.env.DATABASE_URL = uri.toString();
    expect((await getDb().execute(sql`SELECT current_user AS role, session_user AS login,
      current_setting('search_path') AS path, current_setting('statement_timeout') AS timeout,
      current_setting('application_name') AS application`)).rows)
      .toEqual([{ role: "hypercrawl_service", login, path: "hypercrawl,public", timeout: "1234ms", application: "role-boundary-test" }]);
    expect((await getDb().execute(sql`SELECT tenant_id FROM registry_entries ORDER BY tenant_id`)).rows)
      .toEqual([{ tenant_id: "A" }, { tenant_id: "B" }]);
  });

  it.each([
    ["", ""],
    ["-c application_name=escaped\\ name", "escaped name"],
    ["--search_path=hypercrawl,public -c application_name=even\\\\", "even\\"],
  ])("retains supported option escaping for %j", async (options, application) => {
    const uri = new URL(runtimeUrl);
    uri.searchParams.set("options", options);
    process.env.DATABASE_URL = uri.toString();
    expect((await getDb().execute(sql`SELECT current_user AS role, current_setting('application_name') AS application`)).rows)
      .toEqual([{ role: "hypercrawl_service", application }]);
  });

  it.each(["duplicate", "trailing escape", "null byte"])("rejects unsafe URI options: %s", (kind) => {
    const uri = new URL(runtimeUrl);
    if (kind === "duplicate") {
      uri.searchParams.append("options", "-c search_path=hypercrawl");
      uri.searchParams.append("options", "-c role=hypercrawl_app");
    } else {
      uri.searchParams.set("options", kind === "trailing escape" ? "-c application_name=token\\" : "-c application_name=token\0");
    }
    process.env.DATABASE_URL = uri.toString();
    const acquire = vi.spyOn(Pool.prototype, "connect");
    try {
      getDb();
      throw new Error("expected startup options rejection");
    } catch (error) {
      expect((error as Error).message).toBe("DATABASE_URL contains unsupported startup options");
    }
    expect(acquire).not.toHaveBeenCalled();
  });
});
