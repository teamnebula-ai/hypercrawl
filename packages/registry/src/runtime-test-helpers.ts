import { randomBytes } from "node:crypto";
import { Pool, type PoolConfig } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "@hypercrawl/db";
import type { Db } from "@hypercrawl/db";
import { startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "./test-helpers.js";

export interface RuntimeTestEnv extends RegistryTestEnv { runtimeUri: string }
type PoolFactory = (config: PoolConfig, env: RegistryTestEnv) => Pool;
const restorers = new WeakMap<RegistryTestEnv, () => void>();

/** Actual restricted login; admin access serves migration and fixture seeding. */
export async function startRuntimeTestDb(
  tenants: string[] = ["A", "B"],
  createPool: PoolFactory = (config) => new Pool(config),
): Promise<RuntimeTestEnv> {
  const previous = { DATABASE_URL: process.env.DATABASE_URL, APP_DATABASE_URL: process.env.APP_DATABASE_URL };
  const restore = () => {
    for (const key of ["DATABASE_URL", "APP_DATABASE_URL"] as const) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  };
  let env: RegistryTestEnv | undefined, oldPool: Pool | undefined;
  try {
    env = await startRegistryTestDb(tenants);
    restorers.set(env, restore);
    const password = randomBytes(24).toString("hex");
    await env.admin.query(`CREATE ROLE runtime_test_login LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE PASSWORD '${password}'`);
    await env.admin.query("GRANT hypercrawl_app, hypercrawl_service TO runtime_test_login");
    const url = new URL(env.uri);
    url.username = "runtime_test_login";
    url.password = password;
    const runtimeUri = url.toString();
    oldPool = env.pool;
    env.pool = createPool({ connectionString: runtimeUri, options: "-c role=hypercrawl_service" }, env);
    env.db = drizzle({ client: env.pool, schema }) as unknown as Db;
    await oldPool.end();
    oldPool = undefined;
    const role = (await env.pool.query("SELECT current_user AS role")).rows[0]?.role;
    if (role !== "hypercrawl_service") throw new Error("Runtime fixture requires the service role");
    process.env.DATABASE_URL = runtimeUri;
    process.env.APP_DATABASE_URL = runtimeUri;
    return Object.assign(env, { runtimeUri });
  } catch (error) {
    try {
      if (oldPool && oldPool !== env?.pool) await oldPool.end().catch(() => {});
      await stopRegistryTestDb(env);
    } finally { if (env) restorers.delete(env); restore(); }
    throw error;
  }
}

export async function stopRuntimeTestDb(env: RuntimeTestEnv | undefined): Promise<void> {
  const restore = env && restorers.get(env);
  try { await stopRegistryTestDb(env); }
  finally { if (env) restorers.delete(env); restore?.(); }
}
