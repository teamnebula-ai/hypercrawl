#!/usr/bin/env bash
#
# provision-db.sh — ensure a Postgres the HyperCrawl engine can use.
#
# Milestone 0 of the run-primitives work: the GCP deploy never provisioned a
# database, so every DB-backed feature (registry, capability memory, change
# tracking, and now runs/datasets/schedules/webhooks) degraded silently. This
# script fixes that, idempotently, as part of vm-startup.sh.
#
# Two modes:
#   - EXTERNAL: HYPERCRAWL_DATABASE_URL is the runtime login. vm-startup also
#     reads a one-shot root-only admin URL to create roles, grant membership,
#     and migrate without putting the admin credential in metadata or systemd.
#   - LOCAL (default): install Postgres on the VM and create a `hypercrawl`
#     database owned by a NOLOGIN schema-owner role. The peer-authenticated
#     `hypercrawl` login can assume the NOLOGIN service and app roles. Migration
#     authority stays with the local Postgres administrator.
#
# The resolved URL is written to DATABASE_URL_OUTPUT_FILE with mode 0600. It is
# never printed, since an external URL can contain credentials.
set -euo pipefail

HYPERCRAWL_USER="${HYPERCRAWL_USER:-hypercrawl}"
PG_DB="hypercrawl"
PG_ROLE="hypercrawl"
PG_OWNER_ROLE="hypercrawl_owner"
PG_SERVICE_ROLE="hypercrawl_service"
PG_APP_ROLE="hypercrawl_app"
SOCKET_DIR="/var/run/postgresql"
DATABASE_URL_OUTPUT_FILE="${DATABASE_URL_OUTPUT_FILE:-/run/hypercrawl/database-url}"

log() { echo "==> [provision-db] $*" >&2; }

if [[ ! "${PG_ROLE}" =~ ^[a-z_][a-z0-9_]*$ ]]; then
  log "invalid Postgres login role '${PG_ROLE}'"
  exit 1
fi

write_database_url() {
  local database_url="$1"
  install -d -m 0700 "$(dirname "${DATABASE_URL_OUTPUT_FILE}")"
  umask 077
  printf '%s\n' "${database_url}" > "${DATABASE_URL_OUTPUT_FILE}"
  chmod 0600 "${DATABASE_URL_OUTPUT_FILE}"
  log "wrote database connection settings to ${DATABASE_URL_OUTPUT_FILE}"
}

# ---------------------------------------------------------------------------
# EXTERNAL mode: persist the runtime connection string. vm-startup uses the
# separate administrator connection only during bootstrap and migration.
# ---------------------------------------------------------------------------
if [ -n "${HYPERCRAWL_DATABASE_URL:-}" ]; then
  log "using operator-supplied runtime database URL (external DB); skipping local Postgres"
  write_database_url "${HYPERCRAWL_DATABASE_URL}"
  exit 0
fi

# ---------------------------------------------------------------------------
# LOCAL mode — install + start Postgres (idempotent).
# ---------------------------------------------------------------------------
if ! command -v psql >/dev/null 2>&1; then
  log "installing postgresql"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get install -y --no-install-recommends postgresql postgresql-client
fi

# Debian packages start + enable the cluster on install, but make it explicit so
# a re-run on a stopped box still ends with a running server.
systemctl enable postgresql >/dev/null 2>&1 || true
systemctl start postgresql

# Wait for the server socket (fresh installs take a moment to accept connections).
for _ in $(seq 1 30); do
  if sudo -u postgres psql -tAc "SELECT 1" >/dev/null 2>&1; then break; fi
  sleep 1
done

# Cluster roles are created by the local Postgres administrator. The runtime
# login may assume the BYPASSRLS service role for global workers or the
# RLS-constrained app role for request transactions. The runtime login never
# receives membership in the schema-owner role.
sudo -u postgres psql -v ON_ERROR_STOP=1 <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${PG_OWNER_ROLE}') THEN
    CREATE ROLE ${PG_OWNER_ROLE} NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${PG_SERVICE_ROLE}') THEN
    CREATE ROLE ${PG_SERVICE_ROLE} NOLOGIN BYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${PG_APP_ROLE}') THEN
    CREATE ROLE ${PG_APP_ROLE} NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${PG_ROLE}') THEN
    CREATE ROLE ${PG_ROLE} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT;
  END IF;
END \$\$;
ALTER ROLE ${PG_ROLE} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT;
GRANT ${PG_SERVICE_ROLE}, ${PG_APP_ROLE} TO ${PG_ROLE};
SQL

# Database owned by that role. `CREATE DATABASE` can't run inside a DO block or a
# transaction, so guard it with a gexec on a NOT-EXISTS probe.
sudo -u postgres psql -v ON_ERROR_STOP=1 -tAc \
  "SELECT 'CREATE DATABASE ${PG_DB} OWNER ${PG_OWNER_ROLE}' \
     WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${PG_DB}')" \
  | sudo -u postgres psql -v ON_ERROR_STOP=1
sudo -u postgres psql -v ON_ERROR_STOP=1 -c \
  "ALTER DATABASE ${PG_DB} OWNER TO ${PG_OWNER_ROLE}"

log "local Postgres ready: database '${PG_DB}' owned by '${PG_OWNER_ROLE}'"

# The service connects as the hypercrawl OS user over the peer-authed socket.
write_database_url "postgresql://${PG_ROLE}@/${PG_DB}?host=${SOCKET_DIR}"
