import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "pg";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterEach, describe, expect, it } from "vitest";

const script = resolve("deploy/gcp/db-migrate.sh");
const dirs: string[] = [];
function fixture(settings: Record<string, string | undefined> = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "hc-migrate-")); dirs.push(dir);
  const bin = join(dir, "bin"); mkdirSync(bin); const calls = join(dir, "calls");
  for (const name of ["npm", "node"]) {
    const file = join(bin, name);
    writeFileSync(file, `#!/bin/sh
if [ '${name}' = node ] && [ -z \"\${PREFLIGHT_MODE:-}\" ] && [ \"$*\" = '--input-type=module' ]; then exec \"$REAL_NODE\" \"$@\"; fi
printf '%s|%s|%s|%s|%s|%s\\n' '${name}' "$*" "\${DATABASE_URL:-}" "\${PGDATABASE:-}" "\${RUNTIME_URL:-}" "\${ADMIN_URL:-}" >> "$FIXTURE_CALLS"
if [ "\${FAIL_COMMAND:-}" = '${name}' ]; then echo 'private driver diagnostic' >&2; exit 19; fi
`);
    chmodSync(file, 0o700);
  }
  const env = { REAL_NODE: process.execPath, PATH: `${bin}:${process.env.PATH}`, FIXTURE_CALLS: calls, REPO_DIR: resolve("."),
    HYPERCRAWL_MIGRATE_DATABASE: "1", HYPERCRAWL_DATABASE_IS_DEDICATED: "1", HYPERCRAWL_TENANT_ID: "fixture-tenant",
    DATABASE_URL: "postgresql://fixture_runtime@ep-fixture-pooler.region.neon.tech/hc?sslmode=require",
    MIGRATION_DATABASE_URL: "postgresql://fixture_admin@ep-fixture.region.neon.tech/hc?sslmode=require", ...settings };
  return { dir, calls, env, run: () => spawnSync("bash", [script], { env, encoding: "utf8" }) };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("operator migration authority", () => {
  it("does nothing without migration opt-in", () => {
    const f = fixture({ HYPERCRAWL_MIGRATE_DATABASE: undefined });
    expect(f.run().status).toBe(0); expect(existsSync(f.calls)).toBe(false);
  });
  it.each([
    { HYPERCRAWL_TENANT_ID: "" }, { HYPERCRAWL_TENANT_ID: "  " },
    { MIGRATION_DATABASE_URL: "" }, { HYPERCRAWL_DATABASE_IS_DEDICATED: "0" },
    { MIGRATION_DATABASE_URL: "postgresql://admin@different.invalid/hc" },
    { MIGRATION_DATABASE_URL: "postgresql://admin@ep-fixture.region.neon.tech/other" },
    { DATABASE_URL: "postgresql://runtime@host/hc?host=first&host=other" },
    { DATABASE_URL: "postgresql://runtime@host/hc?dbname=other" },
    { DATABASE_URL: "postgresql://runtime@host/.", MIGRATION_DATABASE_URL: "postgresql://admin@host/." },
    { DATABASE_URL: "postgresql://runtime@host/..", MIGRATION_DATABASE_URL: "postgresql://admin@host/.." },
    { DATABASE_URL: "postgresql://runtime@host/hc?database=other" },
    { DATABASE_URL: "postgresql://runtime@host/hc?host=" },
    { DATABASE_URL: "postgresql://runtime@host/hc?port=5432junk" },
  ])("rejects missing or conflicting targets before commands: %j", (settings) => {
    const f = fixture(settings); expect(f.run().status).toBe(1); expect(existsSync(f.calls)).toBe(false);
  });
  it("uses admin only for migration/seed and runtime only for login/preflight", () => {
    const f = fixture(); const result = f.run(); expect(result.status).toBe(0);
    const commands = readFileSync(f.calls, "utf8").trim().split("\n");
    expect(commands).toHaveLength(6);
    expect(commands.slice(1, 4).map((line) => line.split("|")[1])).toEqual([
      "run --silent db:rls-bootstrap --workspace @hypercrawl/db", "run --silent db:migrate --workspace @hypercrawl/db", "run --silent db:rls-bootstrap --workspace @hypercrawl/db",
    ]);
    for (const line of commands.slice(1, 4)) expect(line.split("|")[2]).toBe(f.env.MIGRATION_DATABASE_URL);
    expect(commands[4]!.startsWith("node|--import tsx --input-type=module|")).toBe(true);
    expect(commands[4]!.split("|")[4]).toBe(f.env.DATABASE_URL);
    expect(commands[4]!.split("|")[5]).toBe(f.env.MIGRATION_DATABASE_URL);
    expect(commands[5]!.split("|")[2]).toBe(f.env.MIGRATION_DATABASE_URL);
    expect(result.stdout + result.stderr).not.toContain(f.env.DATABASE_URL);
    expect(result.stdout + result.stderr).not.toContain(f.env.MIGRATION_DATABASE_URL);
  });
  it("stops on provider role/bootstrap refusal with a fixed diagnostic", () => {
    const f = fixture({ FAIL_COMMAND: "npm" }); const result = f.run();
    expect(result.status).toBe(1); expect(readFileSync(f.calls, "utf8").trim().split("\n")).toHaveLength(2);
    expect(result.stderr).toContain("check provider role capabilities");
    expect(result.stderr).not.toContain("private driver diagnostic");
  });
});

describe("isolated migration runtime proof", () => {
  it("migrates, grants the restricted runtime and preserves its explicit seed on repeat", async () => {
    if (!process.env.DOCKER_HOST) {
      const socket = [join(homedir(), ".colima/default/docker.sock"), join(homedir(), ".docker/run/docker.sock"), "/var/run/docker.sock"].find(existsSync);
      if (socket) { process.env.DOCKER_HOST = `unix://${socket}`; if (socket.includes(".colima")) process.env.TESTCONTAINERS_RYUK_DISABLED ??= "true"; }
    }
    let container: StartedPostgreSqlContainer | undefined; let admin: Client | undefined;
    try {
      container = await new PostgreSqlContainer("postgres:16").withDatabase("hc").start();
      const adminUrl = container.getConnectionUri(); admin = new Client({ connectionString: adminUrl }); await admin.connect();
      await admin.query("CREATE ROLE fixture_runtime LOGIN PASSWORD 'fixture-only' NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS");
      const runtimeUrl = new URL(adminUrl); runtimeUrl.username = "fixture_runtime"; runtimeUrl.password = "fixture-only";
      const env = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HYPERCRAWL_MIGRATE_DATABASE: "1", HYPERCRAWL_DATABASE_IS_DEDICATED: "1",
        DATABASE_URL: runtimeUrl.toString(), MIGRATION_DATABASE_URL: adminUrl, HYPERCRAWL_TENANT_ID: "migration-fixture", HYPERCRAWL_BOOTSTRAP_FIREBASE_UID: "migration-user" };
      for (let attempt = 0; attempt < 2; attempt++) await promisify(execFile)("bash", [script], { env, timeout: 120_000 });
      expect((await admin.query("SELECT id, active_tenant_id FROM hypercrawl.users")).rows).toEqual([{ id: "migration-user", active_tenant_id: "migration-fixture" }]);
      expect((await admin.query("SELECT id FROM hypercrawl.tenants")).rows).toEqual([{ id: "migration-fixture" }]);
      const login = new Client({ connectionString: runtimeUrl.toString() }); await login.connect();
      try { await login.query("SET ROLE hypercrawl_app"); expect((await login.query("SELECT id FROM hypercrawl.tenants")).rows).toEqual([]); }
      finally { await login.end(); }
      // The canonical role itself cannot be the runtime login, even with minimal
      // flags. Admission must fail before any bootstrap or recorded migration.
      await admin.query("CREATE ROLE hypercrawl_owner NOLOGIN");
      for (const role of ["hypercrawl_owner", "hypercrawl_service", "hypercrawl_app"]) {
        await admin.query(`ALTER ROLE ${role} LOGIN PASSWORD 'fixture-only'`);
        const canonicalUrl = new URL(runtimeUrl); canonicalUrl.username = role;
        try {
          await expect(promisify(execFile)("bash", [script], { env: { ...env, DATABASE_URL: canonicalUrl.toString() }, timeout: 120_000 }))
            .rejects.toMatchObject({ stderr: "ERROR: Runtime database membership/preflight failed\n" });
        } finally { await admin.query(`ALTER ROLE ${role} NOLOGIN`); }
      }
      const cases = [
        ["ALTER ROLE hypercrawl_app BYPASSRLS", "ALTER ROLE hypercrawl_app NOBYPASSRLS"],
        ["GRANT hypercrawl_owner TO hypercrawl_service", "REVOKE hypercrawl_owner FROM hypercrawl_service"],
        ["GRANT hypercrawl_service TO fixture_runtime WITH ADMIN OPTION", "REVOKE ADMIN OPTION FOR hypercrawl_service FROM fixture_runtime"],
        ["GRANT hypercrawl_service TO fixture_runtime WITH INHERIT TRUE", "GRANT hypercrawl_service TO fixture_runtime WITH INHERIT FALSE"],
      ];
      for (const [setup, restore] of cases) {
        await admin.query(setup!);
        try { await expect(promisify(execFile)("bash", [script], { env, timeout: 120_000 }))
          .rejects.toMatchObject({ stderr: "ERROR: Runtime database membership/preflight failed\n" }); }
        finally { await admin.query(restore!); }
      }
    } finally { await admin?.end(); await container?.stop(); }
  }, 300_000);
});
