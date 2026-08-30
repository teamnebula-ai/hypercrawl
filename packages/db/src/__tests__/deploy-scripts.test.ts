import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../../..");

describe("GCP database scripts", () => {
  it("writes an external database URL to a private file without printing it", () => {
    const dir = mkdtempSync(join(tmpdir(), "hypercrawl-provision-"));
    const output = join(dir, "database-url");
    const secretUrl = "postgresql://service:secret@db.example/hypercrawl?sslmode=require";
    const result = spawnSync("bash", [join(REPO_ROOT, "deploy/gcp/provision-db.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        HYPERCRAWL_DATABASE_URL: secretUrl,
        DATABASE_URL_OUTPUT_FILE: output,
      },
    });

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
      '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > "$PSQL_ARGS_FILE"\ncat > "$PSQL_STDIN_FILE"\n'
    );
    chmodSync(join(binDir, "npm"), 0o755);
    chmodSync(join(binDir, "psql"), 0o755);

    const result = spawnSync("bash", [join(REPO_ROOT, "deploy/gcp/db-migrate.sh")], {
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
    });

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(argsFile, "utf8")).toContain(`tenant_id=${tenantId}`);
    expect(readFileSync(stdinFile, "utf8")).toContain("VALUES (:'tenant_id'");
  });
});
