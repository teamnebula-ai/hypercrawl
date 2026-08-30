#!/usr/bin/env bash
#
# db-migrate.sh — bring a HyperCrawl database's schema up to date, idempotently.
#
# Runs on every deploy (first boot and re-deploys). Order matters and mirrors the
# test harness (packages/db/src/__tests__/rls.test.ts):
#
#   1. RLS bootstrap  — creates the hypercrawl_service / hypercrawl_app roles the
#                       migrations' CREATE POLICY ... TO hypercrawl_app reference.
#                       (The column REVOKEs are IF-EXISTS guarded, so they no-op
#                       when the tables don't exist yet.)
#   2. Migrate        — drizzle-kit applies drizzle/*.sql (tables + policies),
#                       tracking applied migrations, so a re-run is a no-op.
#   3. RLS bootstrap  — re-run so the column REVOKEs now fire against the tables.
#   4. Seed tenant    — ensure the process-wide 'local' tenant row exists.
#
# Requires DATABASE_URL in the environment. MIGRATION_DATABASE_URL may point at
# a separate administrator/owner connection for managed Postgres. The runtime
# connection remains DATABASE_URL and is used for the SET ROLE preflight.
set -euo pipefail

REPO_DIR="${REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
TENANT_ID="${HYPERCRAWL_TENANT_ID:-local}"
BOOTSTRAP_USER_ID="${HYPERCRAWL_BOOTSTRAP_FIREBASE_UID:-}"

if [ -z "${DATABASE_URL:-}" ]; then
  echo "ERROR: DATABASE_URL is not set" >&2
  exit 1
fi

RUNTIME_DATABASE_URL="${DATABASE_URL}"
MIGRATION_DATABASE_URL="${MIGRATION_DATABASE_URL:-${DATABASE_URL}}"

log() { echo "==> [db-migrate] $*" >&2; }

cd "${REPO_DIR}/packages/db"

# Drizzle and the bootstrap read DATABASE_URL. Keep the runtime URL separate so
# managed databases can migrate with an administrator without installing that
# credential in systemd.
export DATABASE_URL="${MIGRATION_DATABASE_URL}"

log "RLS bootstrap (roles + grants + helper)"
npm run --silent db:rls-bootstrap

log "applying migrations"
npm run --silent db:migrate

log "RLS bootstrap (column REVOKEs, now that tables exist)"
npm run --silent db:rls-bootstrap

if [ "${SKIP_RUNTIME_PREFLIGHT:-0}" != "1" ]; then
  log "preflighting runtime role boundaries"
  PGDATABASE="${RUNTIME_DATABASE_URL}" psql -v ON_ERROR_STOP=1 <<'SQL'
SET ROLE hypercrawl_service;
RESET ROLE;
SET ROLE hypercrawl_app;
RESET ROLE;
SQL
fi

log "seeding tenant '${TENANT_ID}'"
PGDATABASE="${MIGRATION_DATABASE_URL}" psql -v ON_ERROR_STOP=1 \
  -v tenant_id="${TENANT_ID}" <<'SQL'
INSERT INTO hypercrawl.tenants (id, name, slug)
VALUES (:'tenant_id', 'Local', 'tenant-' || :'tenant_id')
ON CONFLICT (id) DO NOTHING;
SQL

if [ -n "${BOOTSTRAP_USER_ID}" ]; then
  log "enrolling bootstrap Firebase user"
  PGDATABASE="${MIGRATION_DATABASE_URL}" psql -v ON_ERROR_STOP=1 \
    -v tenant_id="${TENANT_ID}" -v user_id="${BOOTSTRAP_USER_ID}" <<'SQL'
INSERT INTO hypercrawl.users (id, email, active_tenant_id)
VALUES (
  :'user_id',
  'bootstrap-' || md5(:'user_id') || '@firebase.invalid',
  :'tenant_id'
)
ON CONFLICT (id) DO UPDATE SET active_tenant_id = EXCLUDED.active_tenant_id;
SQL
fi

log "schema up to date"
