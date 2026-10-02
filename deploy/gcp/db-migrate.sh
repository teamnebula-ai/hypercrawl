#!/usr/bin/env bash
# One-shot migration authority belongs to the operator, outside the runtime unit.
set -euo pipefail
fail() { echo "ERROR: $*" >&2; exit 1; }
if [ "${HYPERCRAWL_MIGRATE_DATABASE:-0}" != 1 ]; then
  echo "Database migration disabled." >&2
  exit 0
fi
[ "${HYPERCRAWL_DATABASE_IS_DEDICATED:-0}" = 1 ] || fail "Historical migrations require an explicitly dedicated database"
RUNTIME_URL="${DATABASE_URL:?DATABASE_URL is required}"
ADMIN_URL="${MIGRATION_DATABASE_URL:?MIGRATION_DATABASE_URL is required}"
TENANT_ID="${HYPERCRAWL_TENANT_ID:?HYPERCRAWL_TENANT_ID is required}"
[[ "$TENANT_ID" =~ [^[:space:]] ]] || fail "HYPERCRAWL_TENANT_ID must be nonempty"
REPO_DIR="${REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
# Check authority targets without printing either credential. Neon pooled and
# unpooled endpoints for the same branch normalize to the same endpoint.
cd "$REPO_DIR"
RUNTIME_URL="$RUNTIME_URL" ADMIN_URL="$ADMIN_URL" node --input-type=module >/dev/null 2>&1 <<'JS' \
  || fail "Runtime and migration URLs must name the same database endpoint"
import { Client } from "pg";
function target(value) {
  if (typeof value !== "string" || /[\r\n]/.test(value)) throw new Error("Invalid URL");
  const path = value.match(/^postgres(?:ql)?:\/\/[^/?#]+\/([A-Za-z0-9_.-]+)(?:\?[^#]*)?$/)?.[1];
  if (!path || path === "." || path === "..") throw new Error("Explicit database required");
  const url = new URL(value);
  if (!url.hostname || url.searchParams.get("host") === "") throw new Error("Explicit host required");
  for (const key of ["dbname", "database", "hostaddr", "service", "servicefile"]) {
    if (url.searchParams.has(key)) throw new Error("Ambiguous routing");
  }
  for (const key of ["host", "port"]) {
    if (url.searchParams.getAll(key).length > 1) throw new Error("Duplicate routing");
  }
  const port = url.searchParams.get("port") ?? (url.port || "5432");
  if (!/^[0-9]+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error("Invalid port");
  // Use the same parser and environment defaults as the migration/runtime driver.
  // Comparing its result to the explicit path excludes username/PGDATABASE fallbacks.
  const effective = new Client({ connectionString: value }).connectionParameters;
  let host = effective.host;
  if (typeof host !== "string" || !host || /[,%\s/\\]/.test(host) || effective.isDomainSocket
      || effective.database !== path || effective.port !== Number(port)) throw new Error("Invalid target");
  host = host.toLowerCase();
  if (host.endsWith(".neon.tech")) host = host.replace(/-pooler(?=\.)/, "");
  return [host, effective.port, effective.database];
}
try {
  if (JSON.stringify(target(process.env.RUNTIME_URL)) !== JSON.stringify(target(process.env.ADMIN_URL))) {
    throw new Error("Conflicting targets");
  }
} catch { process.exitCode = 1; }
JS
preflight_runtime() {
PREFLIGHT_MODE="$1" RUNTIME_URL="$RUNTIME_URL" ADMIN_URL="$ADMIN_URL" node --import tsx --input-type=module >/dev/null 2>&1 <<'JS' \
  || fail "Runtime database membership/preflight failed"
import { Client } from "pg";
import { isSupabaseConnectionString } from "./packages/db/src/connection.ts";
const makeClient = (url) => new Client({ connectionString: url,
  ssl: isSupabaseConnectionString(url) ? { rejectUnauthorized: false } : undefined });
const runtime = makeClient(process.env.RUNTIME_URL);
const admin = makeClient(process.env.ADMIN_URL);
async function preflight() {
  try {
    await runtime.connect();
    await admin.connect();
    const role = (await runtime.query("SELECT session_user AS name")).rows[0]?.name;
    if (typeof role !== "string" || ["hypercrawl_owner", "hypercrawl_service", "hypercrawl_app"].includes(role)
        || !/^[a-zA-Z_][a-zA-Z0-9_.-]{0,62}$/.test(role)) throw new Error("Invalid runtime login");
    const invalid = await admin.query(`SELECT EXISTS (
      SELECT FROM pg_roles WHERE rolname IN ('hypercrawl_owner', 'hypercrawl_service', 'hypercrawl_app', $1)
      AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication
        OR rolbypassrls <> (rolname = 'hypercrawl_service')
        OR (rolname IN ('hypercrawl_owner', 'hypercrawl_service', 'hypercrawl_app') AND rolcanlogin) OR (rolname IN ('hypercrawl_app', $1) AND rolinherit))
    ) OR EXISTS (
      SELECT FROM pg_auth_members m JOIN pg_roles u ON u.oid=m.member JOIN pg_roles r ON r.oid=m.roleid
      WHERE u.rolname IN ('hypercrawl_owner', 'hypercrawl_service', 'hypercrawl_app')
        OR (u.rolname=$1 AND (r.rolname NOT IN ('hypercrawl_service', 'hypercrawl_app')
          OR m.admin_option OR COALESCE((to_jsonb(m)->>'inherit_option')::boolean,u.rolinherit)
          OR NOT COALESCE((to_jsonb(m)->>'set_option')::boolean,true)))
    ) AS invalid`, [role]);
    if (invalid.rows[0]?.invalid !== false) throw new Error("Unexpected runtime role privileges");
    if (process.env.PREFLIGHT_MODE === "check") return;
    await admin.query(`GRANT hypercrawl_service, hypercrawl_app TO "${role.replaceAll('"', '""')}"`);
    for (const target of ["hypercrawl_service", "hypercrawl_app"]) {
      await runtime.query(`SET ROLE ${target}`);
      await runtime.query("SELECT id FROM hypercrawl.tenants LIMIT 0");
      await runtime.query("RESET ROLE");
    }
  } finally {
    const results = await Promise.allSettled([runtime.end(), admin.end()]);
    if (results.some((result) => result.status === "rejected")) throw new Error("Database cleanup failed");
  }
}
await preflight().catch(() => { process.exitCode = 1; });
JS
}
# Reject existing privilege paths before bootstrap grants or schema changes.
preflight_runtime check
# Run migration clients with the administrator URL; never export it to a service
# environment file. Fixed diagnostics exclude driver errors and SQL parameters.
for task in db:rls-bootstrap db:migrate db:rls-bootstrap; do
  DATABASE_URL="$ADMIN_URL" npm run --silent "$task" --workspace @hypercrawl/db >/dev/null 2>&1 \
    || fail "Database migration step failed: $task (check provider role capabilities)"
done
preflight_runtime grant
DATABASE_URL="$ADMIN_URL" HYPERCRAWL_TENANT_ID="$TENANT_ID" \
  node --import tsx packages/db/scripts/seed-runtime.ts >/dev/null 2>&1 \
  || fail "Runtime database seeding failed"
echo "Database migration and runtime preflight complete." >&2
