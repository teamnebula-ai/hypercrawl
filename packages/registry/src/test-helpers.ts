/**
 * Shared testcontainers harness for the registry's Postgres-backed tests.
 *
 * Mirrors packages/db/src/__tests__/rls.test.ts: start postgres:16, apply the
 * generated migration (@hypercrawl/db's drizzle/0000_*.sql) plus rls_bootstrap.sql
 * (twice — bootstrap → migration → bootstrap, so the column REVOKEs fire against
 * the now-present tables), then seed a `local` tenant. Returns a SERVICE-ROLE
 * drizzle client (BYPASSRLS) bound to the ephemeral DB for the Registry /
 * SessionStore under test, plus the started container so the suite can stop it.
 *
 * NOTE: only used from *.test.ts. Kept in src/ (not a __tests__ dir) so it's a
 * normal module import; vitest's include glob only treats *.test.ts as suites.
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { Client, Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { closeDb, closeAppDb } from "@hypercrawl/db";
// Type-only import: erased at compile time so merely importing this module
// (e.g. for hasContainerRuntime) does NOT load @testcontainers/postgresql. Its
// bundled undici crashes at import on some Node versions (headless autoloop box:
// `webidl.util.markAsUncloneable is not a function`), which would defeat the
// describe.skipIf(!RUN) gate below by dying before the gate can skip. The value
// (PostgreSqlContainer) is dynamically imported inside startRegistryTestDb,
// which only runs when a container runtime is present (CI/dev).
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import * as schema from "@hypercrawl/db";
import type { Db } from "@hypercrawl/db";

// --- Docker runtime discovery (best effort) -------------------------------
// Mirror rls.test.ts: on macOS the daemon may be Colima; probe well-known
// socket locations when DOCKER_HOST is unset and disable Ryuk on Colima.
function dockerSocketCandidates(): string[] {
  return [
    join(homedir(), ".colima/default/docker.sock"),
    join(homedir(), ".docker/run/docker.sock"),
    "/var/run/docker.sock",
  ];
}

function ensureDockerHost(): void {
  if (process.env.DOCKER_HOST) return;
  const found = dockerSocketCandidates().find((p) => existsSync(p));
  if (found) {
    process.env.DOCKER_HOST = `unix://${found}`;
    if (found.includes(".colima")) {
      process.env.TESTCONTAINERS_RYUK_DISABLED ??= "true";
    }
  }
}

/**
 * True when a Docker daemon is reachable (DOCKER_HOST set, or a well-known
 * socket exists). The Postgres-backed suites need testcontainers, which needs
 * a container runtime; environments without one (e.g. the headless autoloop
 * box) have no Docker and would otherwise hard-fail in beforeAll. Suites guard
 * on this and `describe.skipIf` themselves so they still run fully on CI/dev
 * machines (where Docker is present) but skip cleanly where it is absent —
 * mirroring how the real-browser suites are environment-validated, not deleted.
 */
export function hasContainerRuntime(): boolean {
  ensureDockerHost();
  try {
    execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      env: process.env,
      stdio: "ignore",
      timeout: 2_000,
    });
    return true;
  } catch {
    // A stale socket, missing Docker CLI, or stopped daemon is not a usable
    // test runtime. The Postgres suites should skip cleanly in all three cases.
    return false;
  }
}

/**
 * Resolve @hypercrawl/db's package root so we can read its drizzle/ artifacts.
 * The db package is a workspace sibling of registry; resolve it relative to this
 * file's location (packages/registry/src/) -> packages/db. (Resolving via
 * require.resolve("@hypercrawl/db/package.json") fails because the package's
 * exports map doesn't expose ./package.json.)
 */
function dbPackageRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url)); // packages/registry/src
  return resolve(here, "..", "..", "db");
}

function readMigrationSql(dbRoot: string): string {
  const dir = resolve(dbRoot, "drizzle");
  // Apply ALL migrations in filename (== journal) order, not just 0000 — a new
  // migration (e.g. 0001 capability_memory) must reach the ephemeral test DB or
  // its table is missing. Filenames are zero-padded, so lexicographic sort is
  // migration order.
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();
  if (files.length === 0) {
    throw new Error("No NNNN_*.sql migrations found in @hypercrawl/db/drizzle/");
  }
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

export interface RegistryTestEnv {
  container: StartedPostgreSqlContainer;
  db: Db;
  admin: Client;
  uri: string;
  /** The pool backing `db`; ended in stopRegistryTestDb so it doesn't outlive the container. */
  pool: Pool;
}

/**
 * Start an ephemeral Postgres, apply the migration + RLS bootstrap, seed the
 * given tenants, and return a service-role drizzle client bound to it.
 *
 * @param tenants tenant ids to seed (default ['local']).
 */
export async function startRegistryTestDb(tenants: string[] = ["local"]): Promise<RegistryTestEnv> {
  ensureDockerHost();
  // Lazy value import (see the type-only import note at the top of this file):
  // load @testcontainers/postgresql only here, on the container path that runs
  // solely where a runtime is present, so an import-time crash can't defeat the
  // env-gated skip in the Postgres-backed suites.
  const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
  const container = await new PostgreSqlContainer("postgres:16").start();
  const uri = container.getConnectionUri();

  // Surface to lazy clients (getDb / withTenantContext) in case anything reads env.
  process.env.DATABASE_URL = uri;
  process.env.APP_DATABASE_URL = uri;

  const admin = new Client({ connectionString: uri });
  await admin.connect();


  const dbRoot = dbPackageRoot();
  const bootstrap = readFileSync(resolve(dbRoot, "drizzle", "rls_bootstrap.sql"), "utf8");

  // bootstrap (roles) -> migration (tables + policies) -> bootstrap (column REVOKEs).
  await admin.query(bootstrap);
  for (const stmt of splitStatements(readMigrationSql(dbRoot))) {
    await admin.query(stmt);
  }
  await admin.query(bootstrap);

  // Only NOW point unqualified names at the hypercrawl schema.
  //
  // AFTER the migrations, deliberately. Migration 0004 moves the tables from
  // `public` into `hypercrawl`, but 0000-0003 create them unqualified and then
  // add foreign keys that name `"public"."tenants"` explicitly. Setting the
  // path before they run sends `CREATE TABLE tenants` into `hypercrawl`, and
  // those FKs then fail with `relation "public.tenants" does not exist`. The
  // migrations must see the default path; only the seeding below needs the new
  // one.
  await admin.query("SET search_path TO hypercrawl, public");

  // Seed tenants (+ a user per tenant for FK completeness). Superuser bypasses RLS.
  for (const t of tenants) {
    await admin.query(`INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $3)`, [
      t,
      `Tenant ${t}`,
      `tenant-${t}`,
    ]);
    await admin.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
      `user-${t}`,
      `${t}@example.com`,
    ]);
  }

  // Service-role drizzle client (BYPASSRLS == superuser here) bound to this DB.
  // Own pool so we can end it deterministically at teardown. schema is the
  // @hypercrawl/db namespace (a superset of the table module the Db type is
  // generic over); cast to Db so callers get the repository type.
  const pool = new Pool({ connectionString: uri });
  const db = drizzle({ client: pool, schema }) as unknown as Db;

  return { container, db, admin, uri, pool };
}

export async function stopRegistryTestDb(env: RegistryTestEnv | undefined): Promise<void> {
  if (!env) return;
  // Close every pool that may point at this container BEFORE stopping it, so no
  // open connection gets a "terminating connection due to administrator command"
  // when the container goes away: the injected helper pool, plus the lazy
  // service/app singletons that module-wrapper calls (getSession/putSession,
  // CLI commands) may have opened against this same DATABASE_URL.
  await closeDb().catch(() => {});
  await closeAppDb().catch(() => {});
  if (env.pool) await env.pool.end().catch(() => {});
  if (env.admin) await env.admin.end().catch(() => {});
  if (env.container) await env.container.stop();
}
