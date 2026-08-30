import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../../..");

function createMigrationHarness(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const binDir = join(dir, "bin");
  const commandLog = join(dir, "commands.log");
  const releaseRoot = join(dir, "releases");
  const sourceDir = join(dir, "source");
  mkdirSync(binDir);
  mkdirSync(releaseRoot);
  mkdirSync(join(sourceDir, "deploy/gcp"), { recursive: true });
  mkdirSync(join(sourceDir, "packages/db"), { recursive: true });
  copyFileSync(
    join(REPO_ROOT, "deploy/gcp/db-migrate.sh"),
    join(sourceDir, "deploy/gcp/db-migrate.sh"),
  );
  writeFileSync(join(sourceDir, "packages/db/package.json"), "{}\n");
  expect(spawnSync("git", ["init", "-q", sourceDir]).status).toBe(0);
  expect(spawnSync("git", ["-C", sourceDir, "add", "."]).status).toBe(0);
  const commit = spawnSync(
    "git",
    [
      "-C",
      sourceDir,
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=HyperCrawl Test",
      "-c",
      "user.email=test@hypercrawl.invalid",
      "commit",
      "-qm",
      "fixture",
    ],
    { encoding: "utf8" },
  );
  expect(commit.status, commit.stderr).toBe(0);
  const rev = spawnSync("git", ["-C", sourceDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  });
  expect(rev.status, rev.stderr).toBe(0);

  const writeExecutable = (name: string, contents: string) => {
    const path = join(binDir, name);
    writeFileSync(path, contents);
    chmodSync(path, 0o755);
  };

  writeExecutable(
    "sudo",
    `#!/usr/bin/env bash
set -euo pipefail
printf 'sudo ' >> "$COMMAND_LOG"
printf '%q ' "$@" >> "$COMMAND_LOG"
printf '\n' >> "$COMMAND_LOG"
run_as=root
if [ "\${1:-}" = "-u" ]; then
  run_as="$2"
  shift 2
fi
while [[ "\${1:-}" == --preserve-env=* ]]; do
  shift
done
STUB_EXEC_USER="$run_as" "$@"
`,
  );
  writeExecutable(
    "env",
    `#!/usr/bin/env bash
set -euo pipefail
printf 'env user=%q ' "\${STUB_EXEC_USER:-root}" >> "$COMMAND_LOG"
printf '%q ' "$@" >> "$COMMAND_LOG"
printf '\n' >> "$COMMAND_LOG"
exec /usr/bin/env "$@"
`,
  );
  writeExecutable(
    "npm",
    `#!/usr/bin/env bash
set -euo pipefail
printf 'npm user=%q database_url_set=%q ' \
  "\${STUB_EXEC_USER:-root}" "\${DATABASE_URL:+yes}" >> "$COMMAND_LOG"
printf '%q ' "$@" >> "$COMMAND_LOG"
printf '\n' >> "$COMMAND_LOG"
`,
  );
  writeExecutable(
    "psql",
    `#!/usr/bin/env bash
set -euo pipefail
printf 'psql user=%q pgdatabase_set=%q ' \
  "\${STUB_EXEC_USER:-root}" "\${PGDATABASE:+yes}" >> "$COMMAND_LOG"
printf '%q ' "$@" >> "$COMMAND_LOG"
printf '\n' >> "$COMMAND_LOG"
cat >/dev/null || true
`,
  );

  return {
    binDir,
    commandLog,
    migrationCommit: rev.stdout.trim(),
    releaseRoot,
    sourceDir,
  };
}

describe("GCP database scripts", () => {
  it("writes an external database URL to a private file without printing it", () => {
    const dir = mkdtempSync(join(tmpdir(), "hypercrawl-provision-"));
    const output = join(dir, "database-url");
    const secretUrl =
      "postgresql://service:secret@db.example/hypercrawl?sslmode=require";
    const result = spawnSync(
      "bash",
      [join(REPO_ROOT, "deploy/gcp/provision-db.sh")],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HYPERCRAWL_DATABASE_URL: secretUrl,
          DATABASE_URL_OUTPUT_FILE: output,
        },
      },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    expect(readFileSync(output, "utf8")).toBe(`${secretUrl}\n`);
    expect(statSync(output).mode & 0o777).toBe(0o600);
  });

  it("passes the tenant seed through a psql variable instead of SQL interpolation", () => {
    const dir = mkdtempSync(join(tmpdir(), "hypercrawl-migrate-"));
    const binDir = join(dir, "bin");
    const argsFile = join(dir, "psql-args");
    const stdinFile = join(dir, "psql-stdin");
    const tenantId = "tenant'quoted";
    spawnSync("mkdir", ["-p", binDir]);
    writeFileSync(join(binDir, "npm"), "#!/usr/bin/env bash\nexit 0\n");
    writeFileSync(
      join(binDir, "psql"),
      '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > "$PSQL_ARGS_FILE"\ncat > "$PSQL_STDIN_FILE"\n',
    );
    chmodSync(join(binDir, "npm"), 0o755);
    chmodSync(join(binDir, "psql"), 0o755);

    const result = spawnSync(
      "bash",
      [join(REPO_ROOT, "deploy/gcp/db-migrate.sh")],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          DATABASE_URL: "postgresql://service@localhost/hypercrawl",
          HYPERCRAWL_TENANT_ID: tenantId,
          REPO_DIR: REPO_ROOT,
          PSQL_ARGS_FILE: argsFile,
          PSQL_STDIN_FILE: stdinFile,
        },
      },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(argsFile, "utf8")).toContain(`tenant_id=${tenantId}`);
    expect(readFileSync(stdinFile, "utf8")).toContain("VALUES (:'tenant_id'");
  });

  it("runs external migrations as root without exposing admin authority to the runtime account", () => {
    const {
      binDir,
      commandLog,
      migrationCommit,
      releaseRoot,
      sourceDir,
    } = createMigrationHarness(
      "hypercrawl-external-migrate-",
    );
    const runtimeUrl = "postgresql://runtime@external/hypercrawl";
    const adminUrl = "postgresql://admin@external/hypercrawl";
    const result = spawnSync(
      "bash",
      [join(REPO_ROOT, "deploy/gcp/run-db-migrations.sh")],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          COMMAND_LOG: commandLog,
          DATABASE_IS_EXTERNAL: "1",
          DATABASE_URL: runtimeUrl,
          HYPERCRAWL_BOOTSTRAP_FIREBASE_UID: "firebase-user",
          HYPERCRAWL_DATABASE_ADMIN_URL: adminUrl,
          HYPERCRAWL_USER: "hypercrawl",
          MIGRATION_COMMIT: migrationCommit,
          MIGRATION_RELEASE_ROOT: releaseRoot,
          MIGRATION_SOURCE_DIR: sourceDir,
          MIGRATION_SOURCE_TRUST_CHECK: "0",
          REPO_DIR: REPO_ROOT,
        },
      },
    );

    expect(result.status, result.stderr).toBe(0);
    const commands = readFileSync(commandLog, "utf8").replaceAll("\\?", "?");
    expect(commands).toContain("database_url_set=yes");
    expect(commands).toContain("pgdatabase_set=yes");
    expect(commands).not.toContain(runtimeUrl);
    expect(commands).not.toContain(adminUrl);
    expect(commands).not.toContain("env user=hypercrawl");
  });

  it("runs local migrations as postgres and gives the runtime account only a role preflight", () => {
    const {
      binDir,
      commandLog,
      migrationCommit,
      releaseRoot,
      sourceDir,
    } = createMigrationHarness(
      "hypercrawl-local-migrate-",
    );
    const runtimeUrl =
      "postgresql://hypercrawl@/hypercrawl?host=/var/run/postgresql";
    const localAdminUrl =
      "postgresql://postgres@/hypercrawl?host=/var/run/postgresql";
    const result = spawnSync(
      "bash",
      [join(REPO_ROOT, "deploy/gcp/run-db-migrations.sh")],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          COMMAND_LOG: commandLog,
          DATABASE_IS_EXTERNAL: "0",
          DATABASE_URL: runtimeUrl,
          HYPERCRAWL_BOOTSTRAP_FIREBASE_UID: "firebase-user",
          HYPERCRAWL_USER: "hypercrawl",
          MIGRATION_COMMIT: migrationCommit,
          MIGRATION_RELEASE_ROOT: releaseRoot,
          MIGRATION_SOURCE_DIR: sourceDir,
          MIGRATION_SOURCE_TRUST_CHECK: "0",
          REPO_DIR: REPO_ROOT,
        },
      },
    );

    expect(result.status, result.stderr).toBe(0);
    const commands = readFileSync(commandLog, "utf8").replaceAll("\\?", "?");
    expect(commands).toContain("sudo -u postgres --preserve-env=");
    expect(commands).toContain("sudo -u hypercrawl --preserve-env=PGDATABASE");
    expect(commands).toContain("psql user=hypercrawl pgdatabase_set=yes");
    expect(commands).not.toContain(runtimeUrl);
    expect(commands).not.toContain(localAdminUrl);
  });

  it("keeps migration authority out of the runtime account configuration", () => {
    const startup = readFileSync(
      join(REPO_ROOT, "deploy/gcp/vm-startup.sh"),
      "utf8",
    );
    const provision = readFileSync(
      join(REPO_ROOT, "deploy/gcp/provision-db.sh"),
      "utf8",
    );
    const runner = readFileSync(
      join(REPO_ROOT, "deploy/gcp/run-db-migrations.sh"),
      "utf8",
    );

    expect(startup).toContain("git clone --mirror");
    expect(startup).toContain("migration source must remain root-owned");
    expect(startup).toContain(
      'archive "${HYPERCRAWL_RELEASE_COMMIT}"',
    );
    expect(startup).toContain(
      'bash "${ROOT_RELEASE_DIR}/deploy/gcp/run-db-migrations.sh"',
    );
    expect(startup).not.toContain(
      '( cd "${REPO_DIR}" && npx playwright install-deps',
    );
    expect(startup).not.toContain(
      'bash "${REPO_DIR}/deploy/gcp/provision-db.sh"',
    );
    expect(runner).toContain('archive "${MIGRATION_COMMIT}"');
    expect(runner).toContain("npm ci --ignore-scripts");
    expect(runner).toContain(
      'MIGRATION_DATABASE_URL="${HYPERCRAWL_DATABASE_ADMIN_URL}"',
    );
    expect(runner).not.toContain(
      'sudo -u "${HYPERCRAWL_USER}" env REPO_DIR=',
    );
    expect(runner).not.toContain("PGOPTIONS");
    expect(provision).toContain(
      "GRANT ${PG_SERVICE_ROLE}, ${PG_APP_ROLE} TO ${PG_ROLE}",
    );
    expect(provision).not.toContain(
      "${PG_APP_ROLE}, ${PG_OWNER_ROLE} TO ${PG_ROLE}",
    );
  });

  it("stops the old service before migrations and restarts it after installation", () => {
    const startup = readFileSync(
      join(REPO_ROOT, "deploy/gcp/vm-startup.sh"),
      "utf8",
    );

    expect(startup.indexOf("systemctl stop hypercrawl.service")).toBeLessThan(
      startup.indexOf("deploy/gcp/run-db-migrations.sh"),
    );
    expect(
      startup.indexOf("systemctl restart hypercrawl.service"),
    ).toBeGreaterThan(startup.indexOf("systemctl daemon-reload"));
  });

  it("uses separate external admin and runtime database connections", () => {
    const startup = readFileSync(
      join(REPO_ROOT, "deploy/gcp/vm-startup.sh"),
      "utf8",
    );
    const migrate = readFileSync(
      join(REPO_ROOT, "deploy/gcp/db-migrate.sh"),
      "utf8",
    );
    const runner = readFileSync(
      join(REPO_ROOT, "deploy/gcp/run-db-migrations.sh"),
      "utf8",
    );

    expect(startup).toContain("HYPERCRAWL_DATABASE_ADMIN_URL");
    expect(startup).not.toContain("metadata HYPERCRAWL_DATABASE_ADMIN_URL)");
    expect(startup).toContain("HYPERCRAWL_DATABASE_ADMIN_URL_FILE");
    expect(startup).toContain("GRANT hypercrawl_service, hypercrawl_app TO");
    expect(runner).toContain("MIGRATION_DATABASE_URL=");
    expect(migrate).toContain('RUNTIME_DATABASE_URL="${DATABASE_URL}"');
    expect(migrate).toContain(
      'export DATABASE_URL="${MIGRATION_DATABASE_URL}"',
    );
    expect(migrate).toContain(
      'PGDATABASE="${RUNTIME_DATABASE_URL}" psql',
    );
    expect(migrate).not.toContain('psql "${MIGRATION_DATABASE_URL}"');
    expect(startup).not.toContain(
      'psql "${HYPERCRAWL_DATABASE_ADMIN_URL}"',
    );
  });

  it("enrolls the bootstrap Firebase user into the seeded tenant", () => {
    const migrate = readFileSync(
      join(REPO_ROOT, "deploy/gcp/db-migrate.sh"),
      "utf8",
    );

    expect(migrate).toContain("HYPERCRAWL_BOOTSTRAP_FIREBASE_UID");
    expect(migrate).toContain("active_tenant_id");
    expect(migrate).toContain(":'user_id'");
  });
});
