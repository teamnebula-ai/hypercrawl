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
# Requires DATABASE_URL in the environment. Run as a user that can reach the DB
# (the hypercrawl OS user, over the peer-authed socket, in the VM deploy).
set -euo pipefail

REPO_DIR="${REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
TENANT_ID="${HYPERCRAWL_TENANT_ID:-local}"

if [ -z "${DATABASE_URL:-}" ]; then
  echo "ERROR: DATABASE_URL is not set" >&2
  exit 1
fi

log() { echo "==> [db-migrate] $*" >&2; }

cd "${REPO_DIR}/packages/db"

log "RLS bootstrap (roles + grants + helper)"
npm run --silent db:rls-bootstrap

log "applying migrations"
npm run --silent db:migrate

log "RLS bootstrap (column REVOKEs, now that tables exist)"
npm run --silent db:rls-bootstrap

log "seeding tenant '${TENANT_ID}'"
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -v tenant_id="${TENANT_ID}" <<'SQL'
SET ROLE hypercrawl_service;
SET search_path = hypercrawl, public;
INSERT INTO tenants (id, name, slug)
VALUES (:'tenant_id', 'Local', 'tenant-' || :'tenant_id')
ON CONFLICT (id) DO NOTHING;
SQL

log "schema up to date"
