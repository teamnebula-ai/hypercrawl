import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";

const script = resolve(process.env.HYPERCRAWL_PROVISION_SCRIPT || "deploy/gcp/provision-db.sh");
if (!process.env.DOCKER_HOST) {
  const socket = [join(homedir(), ".colima/default/docker.sock"), join(homedir(), ".docker/run/docker.sock"), "/var/run/docker.sock"].find(existsSync);
  if (socket) {
    process.env.DOCKER_HOST = `unix://${socket}`;
    if (socket.includes(".colima")) process.env.TESTCONTAINERS_RYUK_DISABLED ??= "true";
  }
}
const dirs: string[] = [];
function fixture(settings: Record<string, string | undefined> = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "hc-provision-"));
  dirs.push(dir); chmodSync(dir, 0o700);
  const bin = join(dir, "bin"); mkdirSync(bin);
  const calls = join(dir, "calls");
  for (const command of ["psql", "sudo", "apt-get", "systemctl"]) {
    const file = join(bin, command);
    writeFileSync(file, '#!/bin/sh\nprintf "%s\\n" "$0" >> "$FIXTURE_CALLS"\nexit 19\n');
    chmodSync(file, 0o700);
  }
  const output = join(dir, "database-url");
  const env: Record<string, string | undefined> = { PATH: `${bin}:${process.env.PATH}`, FIXTURE_CALLS: calls,
    DATABASE_URL_OUTPUT_FILE: output, ...settings };
  return { dir, output, calls, env, run: () => spawnSync("bash", [script], { env, encoding: "utf8" }) };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("database provisioning opt-in and provider preservation", () => {
  it("does nothing without explicit provisioning opt-in", () => {
    const f = fixture(); const result = f.run();
    expect(result.status).toBe(0);
    expect(existsSync(f.calls)).toBe(false); expect(existsSync(f.output)).toBe(false);
  });
  it("preserves DATABASE_URL including Neon TLS options without local commands or logging it", () => {
    const url = "postgresql://fixture@neon.example.invalid/hc?sslmode=require";
    const f = fixture({ HYPERCRAWL_PROVISION_DATABASE: "1", DATABASE_URL: url });
    const result = f.run(); expect(result.status).toBe(0);
    expect(readFileSync(f.output, "utf8")).toBe(url + "\n");
    expect(statSync(f.output).mode & 0o777).toBe(0o600);
    expect(existsSync(f.calls)).toBe(false); expect(result.stdout + result.stderr).not.toContain(url);
  });
  it("accepts the explicit external setting and rejects conflicting runtime URLs", () => {
    const url = "postgresql://fixture@provider.example.invalid/hc";
    const f = fixture({ HYPERCRAWL_PROVISION_DATABASE: "1", HYPERCRAWL_DATABASE_URL: url });
    expect(f.run().status).toBe(0);
    f.env.DATABASE_URL = url + "-other";
    expect(f.run().status).toBe(1); expect(readFileSync(f.output, "utf8")).toBe(url + "\n");
    expect(existsSync(f.calls)).toBe(false);
  });
  it.each([
    {}, { HYPERCRAWL_DATABASE_MODE: "unknown" },
    { HYPERCRAWL_DATABASE_MODE: "local", DATABASE_URL: "postgresql://fixture@configured.invalid/hc" },
    { DATABASE_URL: "postgresql://fixture@host/hc\nAPP_DATABASE_URL=other" },
  ])("fails invalid configuration without provisioning or replacing output: %j", (settings) => {
    const f = fixture({ HYPERCRAWL_PROVISION_DATABASE: "1", ...settings });
    writeFileSync(f.output, "retained\n"); chmodSync(f.output, 0o600);
    const result = f.run(); expect(result.status).toBe(1);
    expect(readFileSync(f.output, "utf8")).toBe("retained\n"); expect(existsSync(f.calls)).toBe(false);
  });
  it("rejects a symlink output and leaves its target untouched", () => {
    const f = fixture({ HYPERCRAWL_PROVISION_DATABASE: "1", DATABASE_URL: "postgresql://fixture@host/hc" });
    const target = join(f.dir, "target"); writeFileSync(target, "retained"); symlinkSync(target, f.output);
    expect(f.run().status).toBe(1); expect(readFileSync(target, "utf8")).toBe("retained");
  });
  it("rejects a writable output parent", () => {
    const f = fixture({ HYPERCRAWL_PROVISION_DATABASE: "1", DATABASE_URL: "postgresql://fixture@host/hc" });
    chmodSync(f.dir, 0o777); expect(f.run().status).toBe(1); expect(existsSync(f.output)).toBe(false);
  });
});

describe("local database provisioning in isolated PostgreSQL", () => {
  it.each([
    "CREATE ROLE hypercrawl_service NOLOGIN SUPERUSER",
    "CREATE ROLE hypercrawl_owner NOLOGIN; CREATE ROLE hypercrawl_service NOLOGIN BYPASSRLS; GRANT hypercrawl_owner TO hypercrawl_service",
    "CREATE ROLE hypercrawl_service NOLOGIN BYPASSRLS; CREATE ROLE runtime_probe LOGIN NOINHERIT; GRANT hypercrawl_service TO runtime_probe WITH ADMIN OPTION",
    "CREATE ROLE hypercrawl_service NOLOGIN BYPASSRLS; CREATE ROLE runtime_probe LOGIN NOINHERIT; GRANT hypercrawl_service TO runtime_probe WITH INHERIT TRUE",
  ])("rejects privileged canonical roles and unsafe membership options: %s", async (setup) => {
    const container = await new PostgreSqlContainer("postgres:16").withUsername("postgres").withDatabase("postgres").start();
    try {
      expect((await container.exec(["psql", "-U", "postgres", "-d", "postgres", "-c", setup])).exitCode).toBe(0);
      const source = readFileSync(script, "utf8");
      const sql = source.split("<<'SQL'")[1]!.split("\n").slice(2).join("\n").split("\nSQL")[0]!;
      // Feed SQL via container.exec so Crow (Docker socket mount) and GitHub
      // runners behave the same. Host `docker exec -i` returns status 1 under
      // nested socket clients even when the SQL rejection is correct.
      const encoded = Buffer.from(sql, "utf8").toString("base64");
      const result = await container.exec([
        "bash",
        "-c",
        `echo '${encoded}' | base64 -d | psql -U postgres -d postgres -v ON_ERROR_STOP=1 -v runtime_role=runtime_probe`,
      ]);
      expect(result.exitCode).toBe(3);
      expect(result.output).toContain("unexpected privileges");
    } finally { await container.stop(); }
  }, 180_000);

  it("uses the configured OS username and grants only the two runtime roles on repeated provisioning", async () => {
    let container: StartedPostgreSqlContainer | undefined;
    try {
      container = await new PostgreSqlContainer("postgres:16").withUsername("postgres").withDatabase("postgres").withCopyFilesToContainer([
        { source: script, target: "/root/provision-db.sh" },
      ]).start();
      const setup = await container.exec(["bash", "-c", `
mkdir -m 700 /root/bin /root/settings
useradd fixture-worker
printf '#!/bin/sh\\nexit 0\\n' > /root/bin/systemctl
printf '#!/bin/sh\\nshift 2\\nexec gosu postgres "$@"\\n' > /root/bin/sudo
# Host controls exercise the real output-directory validator. This container
# isolates the SQL and OS-user branch; its PostgreSQL image has no Python runtime.
printf '#!/bin/sh\\nexit 0\\n' > /root/bin/python3
chmod 700 /root/bin/*
`]);
      expect(setup.exitCode).toBe(0);
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await container.exec(["bash", "-c", "PATH=/root/bin:$PATH HYPERCRAWL_PROVISION_DATABASE=1 HYPERCRAWL_DATABASE_MODE=local HYPERCRAWL_USER=fixture-worker DATABASE_URL_OUTPUT_FILE=/root/settings/database-url bash /root/provision-db.sh"]);
        expect(result.exitCode, result.output).toBe(0);
      }
      const output = await container.exec(["cat", "/root/settings/database-url"]);
      expect(output.output.trim()).toBe("postgresql://fixture-worker@/hypercrawl?host=/var/run/postgresql");
      const role = await container.exec(["gosu", "postgres", "psql", "-Atc", "SELECT rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolbypassrls,rolinherit FROM pg_roles WHERE rolname='fixture-worker'"]);
      expect(role.output.trim()).toBe("t|f|f|f|f|f");
      const membership = await container.exec(["gosu", "postgres", "psql", "-Atc", "SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid JOIN pg_roles u ON u.oid=m.member WHERE u.rolname='fixture-worker' ORDER BY r.rolname"]);
      expect(membership.output.trim()).toBe("hypercrawl_app\nhypercrawl_service");
      expect((await container.exec(["useradd", "-o", "-u", "0", "fixture-root"])).exitCode).toBe(0);
      const rootAlias = await container.exec(["bash", "-c", "PATH=/root/bin:$PATH HYPERCRAWL_PROVISION_DATABASE=1 HYPERCRAWL_DATABASE_MODE=local HYPERCRAWL_USER=fixture-root DATABASE_URL_OUTPUT_FILE=/root/settings/database-url bash /root/provision-db.sh"]);
      expect(rootAlias.exitCode).toBe(1); expect(rootAlias.output).toContain("UID zero");
      expect((await container.exec(["cat", "/root/settings/database-url"])).output).toBe(output.output);
      const escalate = await container.exec(["gosu", "postgres", "psql", "-c", 'ALTER ROLE "fixture-worker" SUPERUSER']);
      expect(escalate.exitCode).toBe(0);
      const rejected = await container.exec(["bash", "-c", "PATH=/root/bin:$PATH HYPERCRAWL_PROVISION_DATABASE=1 HYPERCRAWL_DATABASE_MODE=local HYPERCRAWL_USER=fixture-worker DATABASE_URL_OUTPUT_FILE=/root/settings/database-url bash /root/provision-db.sh"]);
      expect(rejected.exitCode).toBe(1);
      expect(rejected.output).toContain("Local PostgreSQL role provisioning failed");
      expect((await container.exec(["cat", "/root/settings/database-url"])).output).toBe(output.output);
    } finally { await container?.stop(); }
  }, 180_000);
});
