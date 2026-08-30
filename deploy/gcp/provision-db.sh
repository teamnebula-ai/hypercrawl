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
#   - EXTERNAL: if HYPERCRAWL_DATABASE_URL is set (e.g. Neon or Cloud SQL), use
#     it verbatim and provision nothing locally. This is the escape hatch for
#     moving the DB off-box later without a code change.
#   - LOCAL (default): install Postgres on the VM and create a `hypercrawl`
#     database owned by a least-privilege `hypercrawl` login, reachable over the loopback unix
#     socket with peer auth (the service runs as the `hypercrawl` OS user), so
#     no password is stored anywhere.
#
# It prints the resolved DATABASE_URL on stdout's last line so vm-startup.sh can
# capture it. Diagnostics go to stderr.
#
set -euo pipefail

HYPERCRAWL_USER="${HYPERCRAWL_USER:-hypercrawl}"
PG_DB="hypercrawl"
PG_ROLE="hypercrawl"
SOCKET_DIR="/var/run/postgresql"

log() { echo "==> [provision-db] $*" >&2; }

# ---------------------------------------------------------------------------
# EXTERNAL mode — operator supplied a connection string; use it as-is.
# ---------------------------------------------------------------------------
if [ -n "${HYPERCRAWL_DATABASE_URL:-}" ]; then
  log "using operator-supplied HYPERCRAWL_DATABASE_URL (external DB); skipping local Postgres"
  echo "${HYPERCRAWL_DATABASE_URL}"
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

# Runtime roles require cluster-level attributes, so the postgres administrator
# provisions them before the application-owned bootstrap applies grants.
sudo -u postgres psql -v ON_ERROR_STOP=1 <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hypercrawl_service') THEN
    CREATE ROLE hypercrawl_service NOLOGIN BYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hypercrawl_app') THEN
    CREATE ROLE hypercrawl_app NOLOGIN NOINHERIT NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${PG_ROLE}') THEN
    CREATE ROLE ${PG_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
  END IF;
END \$\$;
ALTER ROLE ${PG_ROLE} NOSUPERUSER NOBYPASSRLS NOINHERIT;
GRANT hypercrawl_service, hypercrawl_app TO ${PG_ROLE};
SQL

# Database owned by that role. `CREATE DATABASE` can't run inside a DO block or a
# transaction, so guard it with a gexec on a NOT-EXISTS probe.
sudo -u postgres psql -v ON_ERROR_STOP=1 -tAc \
  "SELECT 'CREATE DATABASE ${PG_DB} OWNER ${PG_ROLE}' \
     WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${PG_DB}')" \
  | sudo -u postgres psql -v ON_ERROR_STOP=1

log "local Postgres ready: database '${PG_DB}' owned by role '${PG_ROLE}'"

# The service connects as the hypercrawl OS user over the peer-authed socket.
echo "postgresql://${PG_ROLE}@/${PG_DB}?host=${SOCKET_DIR}"
