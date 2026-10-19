import { describe, expect, it, vi } from "vitest";
import { Client, Pool } from "pg";
import { runs, withTenantContext } from "@hypercrawl/db";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb } from "./runtime-test-helpers.js";

describe.skipIf(!hasContainerRuntime())("restricted runtime fixture", () => {
  it("stops the container when the PostgreSQL client constructor fails", async () => {
    const previous = [process.env.DATABASE_URL, process.env.APP_DATABASE_URL, process.env.PGSSLNEGOTIATION];
    const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
    const start = PostgreSqlContainer.prototype.start;
    let container: Awaited<ReturnType<typeof start>> | undefined, stopped = false;
    vi.spyOn(PostgreSqlContainer.prototype, "start").mockImplementation(async function (this: InstanceType<typeof PostgreSqlContainer>, ...args) {
      container = await start.apply(this, args);
      const stop = container.stop.bind(container);
      container.stop = async (...options) => { stopped = true; return stop(...options); };
      return container;
    });
    process.env.PGSSLNEGOTIATION = "fixture-invalid";
    try {
      await expect(startRuntimeTestDb()).rejects.toThrow("sslnegotiation");
      expect(stopped).toBe(true);
      expect(process.env.DATABASE_URL === previous[0] && process.env.APP_DATABASE_URL === previous[1]).toBe(true);
    } finally {
      vi.restoreAllMocks();
      if (previous[2] === undefined) delete process.env.PGSSLNEGOTIATION;
      else process.env.PGSSLNEGOTIATION = previous[2];
      await container?.stop().catch(() => {});
    }
  }, 180_000);

  it("cleans up when a migration fails before the base fixture returns", async () => {
    const previous = [process.env.DATABASE_URL, process.env.APP_DATABASE_URL];
    const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
    const start = PostgreSqlContainer.prototype.start, query = Client.prototype.query;
    let container: Awaited<ReturnType<typeof start>> | undefined;
    let admin: Client | undefined;
    let stopped = false, ended = false;
    vi.spyOn(PostgreSqlContainer.prototype, "start").mockImplementation(async function (this: InstanceType<typeof PostgreSqlContainer>, ...args) {
      container = await start.apply(this, args);
      const stop = container.stop.bind(container);
      container.stop = async (...options) => { stopped = true; return stop(...options); };
      return container;
    });
    vi.spyOn(Client.prototype, "query").mockImplementation(function (this: Client, ...args: unknown[]) {
      if (typeof args[0] === "string" && args[0].startsWith("CREATE TABLE")) {
        admin = this;
        const end = this.end.bind(this);
        this.end = async () => { ended = true; await end(); };
        return Reflect.apply(query, this, ["SELECT * FROM hypercrawl.missing_migration_relation"]);
      }
      return Reflect.apply(query, this, args);
    } as typeof query);
    try {
      await expect(startRuntimeTestDb()).rejects.toMatchObject({ code: "42P01" });
      expect([ended, stopped]).toEqual([true, true]);
      expect(process.env.DATABASE_URL === previous[0] && process.env.APP_DATABASE_URL === previous[1]).toBe(true);
    } finally { vi.restoreAllMocks(); await admin?.end().catch(() => {}); await container?.stop().catch(() => {}); }
  }, 180_000);

  it("uses a real restricted login for workers and tenant transactions, then restores pools and env", async () => {
    const previous = [process.env.DATABASE_URL, process.env.APP_DATABASE_URL];
    const env = await startRuntimeTestDb();
    let ended = false;
    const end = env.pool.end.bind(env.pool);
    env.pool.end = async () => { ended = true; await end(); };
    try {
      await env.admin.query("INSERT INTO hypercrawl.runs(tenant_id,kind) VALUES ('A','crawl'),('B','crawl')");
      const flags = (await env.pool.query("SELECT current_user AS role,session_user AS login,rolsuper,rolbypassrls,rolinherit,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=session_user")).rows;
      expect(flags).toEqual([{ role: "hypercrawl_service", login: "runtime_test_login", rolsuper: false, rolbypassrls: false, rolinherit: false, rolcreatedb: false, rolcreaterole: false }]);
      expect((await env.db.select({ tenant: runs.tenantId }).from(runs)).map((r) => r.tenant).sort()).toEqual(["A", "B"]);
      expect(await withTenantContext("A", (tx) => tx.select({ tenant: runs.tenantId }).from(runs))).toEqual([{ tenant: "A" }]);
      expect(await withTenantContext("B", (tx) => tx.select({ tenant: runs.tenantId }).from(runs))).toEqual([{ tenant: "B" }]);
      const plain = new Pool({ connectionString: env.runtimeUri });
      try { await expect(plain.query("SELECT id FROM hypercrawl.runs")).rejects.toMatchObject({ code: "42501" }); }
      finally { await plain.end(); }
    } finally { await stopRuntimeTestDb(env); }
    expect(ended).toBe(true);
    expect(process.env.DATABASE_URL === previous[0] && process.env.APP_DATABASE_URL === previous[1]).toBe(true);
  }, 180_000);

  it("closes both pools and the container and restores env if runtime connection setup fails", async () => {
    const previous = [process.env.DATABASE_URL, process.env.APP_DATABASE_URL];
    let oldEnded = false, newEnded = false, stopped = false;
    await expect(startRuntimeTestDb(["A"], (config, env) => {
      const oldEnd = env.pool.end.bind(env.pool), stop = env.container.stop.bind(env.container);
      env.pool.end = async () => { oldEnded = true; await oldEnd(); };
      env.container.stop = async (...args) => { stopped = true; return stop(...args); };
      const pool = new Pool(config), end = pool.end.bind(pool);
      pool.end = async () => { newEnded = true; await end(); };
      pool.query = (async () => { throw new Error("fixture connection failure"); }) as typeof pool.query;
      return pool;
    })).rejects.toThrow("fixture connection failure");
    expect([oldEnded, newEnded, stopped]).toEqual([true, true, true]);
    expect(process.env.DATABASE_URL === previous[0] && process.env.APP_DATABASE_URL === previous[1]).toBe(true);
  }, 180_000);
});
