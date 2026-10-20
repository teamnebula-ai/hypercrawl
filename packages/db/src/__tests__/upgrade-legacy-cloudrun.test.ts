import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { applyLegacyCloudRunUpgrade, auditLegacyCloudRunUpgrade } from "../../scripts/upgrade-legacy-cloudrun.js";

const migrations = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle");
if (!process.env.DOCKER_HOST) {
  const socket = [join(homedir(), ".colima/default/docker.sock"), join(homedir(), ".docker/run/docker.sock"), "/var/run/docker.sock"].find(existsSync);
  if (socket) {
    process.env.DOCKER_HOST = `unix://${socket}`;
    if (socket.includes(".colima")) process.env.TESTCONTAINERS_RYUK_DISABLED ??= "true";
  }
}
const available = (() => {
  try { execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], { stdio: "ignore", timeout: 3000 }); return true; }
  catch { return false; }
})();
const options = { expectedDatabase: "hypercrawl", runtimeRole: "hypercrawl_runtime_service" };
const accountId = "00000000-0000-4000-8000-000000000001";
let container: StartedPostgreSqlContainer | undefined;
let admin: Client;

async function scalar(sql: string) { return (await admin.query(sql)).rows[0]; }
async function originalRows() {
  return {
    accounts: (await admin.query("SELECT id,tenant_id,label,encode(storage_state_encrypted,'hex') AS ciphertext,proxy_url,health,updated_at FROM hypercrawl.platform_accounts")).rows,
    sessions: (await admin.query("SELECT id,tenant_id,domain,encode(storage_state_encrypted,'hex') AS ciphertext,updated_at FROM hypercrawl.sessions")).rows,
  };
}

describe.skipIf(!available)("legacy Cloud Run upgrade rehearsal", () => {
  beforeEach(async () => {
    const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
    container = await new PostgreSqlContainer("postgres:17").withDatabase("hypercrawl").start();
    admin = new Client({ connectionString: container.getConnectionUri() });
    await admin.connect();
    await admin.query(`CREATE ROLE cloudsqlsuperuser NOLOGIN;
      CREATE ROLE hypercrawl_app LOGIN CREATEDB CREATEROLE INHERIT;
      GRANT cloudsqlsuperuser TO hypercrawl_app;
      CREATE ROLE hypercrawl_service NOLOGIN BYPASSRLS;
      CREATE ROLE hypercrawl_runtime_service LOGIN NOINHERIT;
      GRANT hypercrawl_service TO hypercrawl_runtime_service;
      CREATE FUNCTION public.current_tenant_id() RETURNS text LANGUAGE sql STABLE
      AS $$ SELECT NULLIF(current_setting('app.current_tenant_id',true),'') $$;`);
    const entries = JSON.parse(readFileSync(join(migrations, "meta/_journal.json"), "utf8")).entries as Array<{ tag: string; when: number }>;
    for (const entry of entries.slice(0, 4)) {
      const source = readFileSync(join(migrations, `${entry.tag}.sql`), "utf8");
      for (const statement of source.split("--> statement-breakpoint").filter((s) => s.trim())) await admin.query(statement);
    }
    // The real legacy database moved schemas manually, without journaling 0004.
    await admin.query(readFileSync(join(migrations, "0004_hypercrawl_schema.sql"), "utf8"));
    await admin.query(`CREATE SCHEMA drizzle AUTHORIZATION hypercrawl_app;
      CREATE TABLE drizzle.__drizzle_migrations(id serial PRIMARY KEY,hash text NOT NULL,created_at bigint);
      ALTER TABLE drizzle.__drizzle_migrations OWNER TO hypercrawl_app;
      ALTER SCHEMA hypercrawl OWNER TO hypercrawl_app;
      ALTER FUNCTION public.current_tenant_id() OWNER TO hypercrawl_app;`);
    for (const entry of entries.slice(0, 4)) {
      const hash = createHash("sha256").update(readFileSync(join(migrations, `${entry.tag}.sql`))).digest("hex");
      await admin.query("INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES($1,$2)", [hash, entry.when]);
    }
    const tables = (await admin.query("SELECT tablename FROM pg_tables WHERE schemaname='hypercrawl'")).rows;
    for (const { tablename } of tables) await admin.query(`ALTER TABLE hypercrawl."${tablename}" OWNER TO hypercrawl_app`);
    await admin.query("INSERT INTO hypercrawl.tenants(id,name,slug) VALUES('hyperscale','Fixture','fixture')");
    await admin.query("INSERT INTO hypercrawl.platform_accounts(id,tenant_id,platform,label,storage_state_encrypted,proxy_url,health) VALUES($1,'hyperscale','instagram','fixture-handle',$2,'http://fixture:opaque@proxy.invalid:12321','healthy')", [accountId, Buffer.from("account-ciphertext-untouched")]);
    await admin.query("INSERT INTO hypercrawl.sessions(tenant_id,domain,storage_state_encrypted) VALUES('hyperscale','instagram.com',$1)", [Buffer.from("session-ciphertext-untouched")]);
  }, 180000);
  afterEach(async () => { await admin?.end(); await container?.stop(); container = undefined; });

  it("audits without writes, upgrades every pending migration, preserves ciphertext and is idempotent", async () => {
    const rows = await originalRows();
    const audit = await auditLegacyCloudRunUpgrade(admin, options);
    expect(audit.issues).toEqual([]);
    expect(audit.applied).toHaveLength(4);
    expect(audit.pending[0]).toBe("0004_hypercrawl_schema");
    expect(audit.pending.at(-1)).toBe("0022_sessions_profile");
    expect(audit.requiresLegacyLoginRetirement).toBe(true);
    expect(await originalRows()).toEqual(rows);
    expect((await scalar("SELECT rolcanlogin FROM pg_roles WHERE rolname='hypercrawl_app'")).rolcanlogin).toBe(true);
    const result = await applyLegacyCloudRunUpgrade(admin, { ...options, confirmPlan: audit.planHash, retireLegacyAppLogin: true });
    expect(result.pending).toEqual([]);
    expect(result.preservedAccountRows).toBe(1);
    expect(result.preservedSessionRows).toBe(1);
    expect(await originalRows()).toEqual(rows);
    expect(await scalar("SELECT rolcanlogin,rolcreatedb,rolcreaterole,rolinherit FROM pg_roles WHERE rolname='hypercrawl_app'"))
      .toEqual({ rolcanlogin: false, rolcreatedb: false, rolcreaterole: false, rolinherit: false });
    expect((await scalar("SELECT tableowner FROM pg_tables WHERE schemaname='hypercrawl' AND tablename='platform_accounts'")).tableowner).toBe("hypercrawl_owner");
    expect((await scalar("SELECT has_column_privilege('hypercrawl_app','hypercrawl.platform_accounts','proxy_url_encrypted','SELECT') AS permitted")).permitted).toBe(false);
    expect((await scalar("SELECT has_column_privilege('hypercrawl_app','hypercrawl.platform_accounts','proxy_url','SELECT') AS permitted")).permitted).toBe(false);
    expect((await scalar("SELECT has_column_privilege('hypercrawl_service','hypercrawl.platform_accounts','proxy_url','SELECT') AS permitted")).permitted).toBe(true);
    await admin.query("SET ROLE hypercrawl_app");
    await expect(admin.query("SELECT proxy_url FROM hypercrawl.platform_accounts")).rejects.toMatchObject({ code: "42501" });
    await admin.query("RESET ROLE; SET ROLE hypercrawl_service");
    expect((await admin.query("SELECT proxy_url FROM hypercrawl.platform_accounts")).rows[0].proxy_url).toBe(rows.accounts[0].proxy_url);
    await admin.query("RESET ROLE");
    expect((await scalar("SELECT pg_has_role('hypercrawl_runtime_service','hypercrawl_app','MEMBER') AS permitted")).permitted).toBe(true);
    const again = await auditLegacyCloudRunUpgrade(admin, options);
    expect(again.requiresLegacyLoginRetirement).toBe(false);
    await applyLegacyCloudRunUpgrade(admin, { ...options, confirmPlan: again.planHash, retireLegacyAppLogin: false });
    expect(await originalRows()).toEqual(rows);
    expect((await scalar("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).n).toBe(23);
  }, 180000);

  it("refuses changed plans and missing explicit retirement without mutating roles, rows or journal", async () => {
    const audit = await auditLegacyCloudRunUpgrade(admin, options);
    const rows = await originalRows();
    await expect(applyLegacyCloudRunUpgrade(admin, { ...options, confirmPlan: "wrong", retireLegacyAppLogin: true })).rejects.toThrow("Audit plan changed");
    await expect(applyLegacyCloudRunUpgrade(admin, { ...options, confirmPlan: audit.planHash, retireLegacyAppLogin: false })).rejects.toThrow("Explicit legacy app login retirement");
    expect(await originalRows()).toEqual(rows);
    expect((await scalar("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).n).toBe(4);
    expect((await scalar("SELECT rolcanlogin FROM pg_roles WHERE rolname='hypercrawl_app'")).rolcanlogin).toBe(true);
  }, 180000);

  it("refuses unrelated ownership and unrecognized migration history", async () => {
    await admin.query("CREATE TABLE public.unrelated_fixture(id int); ALTER TABLE public.unrelated_fixture OWNER TO hypercrawl_app");
    const audit = await auditLegacyCloudRunUpgrade(admin, options);
    expect(audit.issues).toContain("Legacy role owns objects outside the dedicated schemas and known public helpers");
    await expect(applyLegacyCloudRunUpgrade(admin, { ...options, confirmPlan: audit.planHash, retireLegacyAppLogin: true })).rejects.toThrow("outside the dedicated schemas");
    await admin.query("UPDATE drizzle.__drizzle_migrations SET hash='unknown' WHERE id=1");
    await expect(auditLegacyCloudRunUpgrade(admin, options)).rejects.toThrow("exact known release prefix");
    expect((await scalar("SELECT rolcanlogin FROM pg_roles WHERE rolname='hypercrawl_app'")).rolcanlogin).toBe(true);
  }, 180000);

  it("rolls back role changes and all prior DDL when a later migration fails", async () => {
    const directory = mkdtempSync(join(tmpdir(), "hc-migration-rehearsal-"));
    try {
      cpSync(migrations, directory, { recursive: true });
      const file = join(directory, "0016_platform_account_external_org.sql");
      writeFileSync(file, readFileSync(file, "utf8") + "\n--> statement-breakpoint\nSELECT deliberately_missing_rehearsal_function();");
      const rehearsal = { ...options, migrationsDirectory: directory };
      const audit = await auditLegacyCloudRunUpgrade(admin, rehearsal);
      const rows = await originalRows();
      await expect(applyLegacyCloudRunUpgrade(admin, { ...rehearsal, confirmPlan: audit.planHash, retireLegacyAppLogin: true })).rejects.toThrow("deliberately_missing_rehearsal_function");
      expect(await originalRows()).toEqual(rows);
      expect((await scalar("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).n).toBe(4);
      expect((await scalar("SELECT rolcanlogin FROM pg_roles WHERE rolname='hypercrawl_app'")).rolcanlogin).toBe(true);
      expect((await scalar("SELECT to_regclass('hypercrawl.runs') AS relation")).relation).toBe(null);
      expect((await scalar("SELECT count(*)::int AS n FROM pg_roles WHERE rolname='hypercrawl_owner'")).n).toBe(0);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 180000);

  it.each([true, false])("upgrades as a non-superuser administrator with preexisting owner=%s and retains only explicit maintenance access", async (ownerExists) => {
    const password = randomBytes(24).toString("hex");
    await admin.query(`CREATE ROLE migration_admin LOGIN CREATEROLE CREATEDB INHERIT PASSWORD '${password}';
      ${ownerExists ? "CREATE ROLE hypercrawl_owner NOLOGIN NOINHERIT; GRANT hypercrawl_owner TO migration_admin WITH ADMIN TRUE,INHERIT FALSE,SET TRUE;" : ""}
      GRANT hypercrawl_app,hypercrawl_service TO migration_admin WITH ADMIN TRUE,INHERIT FALSE,SET TRUE;
      GRANT cloudsqlsuperuser TO migration_admin WITH ADMIN TRUE,INHERIT TRUE,SET TRUE;
      REVOKE cloudsqlsuperuser FROM hypercrawl_app;
      GRANT cloudsqlsuperuser TO hypercrawl_app GRANTED BY migration_admin;
      ALTER DATABASE hypercrawl OWNER TO cloudsqlsuperuser;`);
    const url = new URL(container!.getConnectionUri()); url.username = "migration_admin"; url.password = password;
    const operator = new Client({ connectionString: url.toString() });
    await operator.connect();
    const memberships = async () => (await admin.query(`SELECT r.rolname AS role,g.rolname AS grantor,m.admin_option,m.inherit_option,m.set_option
      FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid JOIN pg_roles u ON u.oid=m.member JOIN pg_roles g ON g.oid=m.grantor
      WHERE u.rolname='migration_admin' ORDER BY r.rolname,g.rolname`)).rows;
    try {
      const initial = await memberships();
      const rows = await originalRows();
      await expect(auditLegacyCloudRunUpgrade(operator, options)).rejects.toMatchObject({ code: "42501" });
      const scoped = { ...options, temporaryAccess: true };
      const audit = await auditLegacyCloudRunUpgrade(operator, scoped);
      expect(audit.issues).toEqual([]);
      expect(await memberships()).toEqual(initial);
      expect(audit.administratorOwnerAccessAfterUpgrade).toBe("admin-set-noinherit");
      const result = await applyLegacyCloudRunUpgrade(operator, { ...scoped, confirmPlan: audit.planHash, retireLegacyAppLogin: true });
      expect(await originalRows()).toEqual(rows);
      const final = await memberships();
      expect(final.filter((edge) => edge.role !== "hypercrawl_owner")).toEqual(initial.filter((edge) => edge.role !== "hypercrawl_owner"));
      if (ownerExists) expect(final).toEqual(initial);
      expect(result.administratorOwnerMemberships.some((edge) => edge.admin)).toBe(true);
      expect(result.administratorOwnerMemberships.some((edge) => edge.set)).toBe(true);
      expect(result.administratorOwnerMemberships.every((edge) => !edge.inherit)).toBe(true);
      expect(final.some((edge) => edge.role === "hypercrawl_owner" && edge.admin_option)).toBe(true);
      expect((await scalar("SELECT rolcanlogin FROM pg_roles WHERE rolname='hypercrawl_app'")).rolcanlogin).toBe(false);
    } finally { await operator.end(); }
  }, 180000);
});
