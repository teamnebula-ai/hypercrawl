#!/usr/bin/env bash
# Run only during an operator-approved provisioning step; never fall back to local.
set -euo pipefail
fail() { echo "ERROR: $*" >&2; exit 1; }
if [ "${HYPERCRAWL_PROVISION_DATABASE:-0}" != 1 ]; then
  echo "Database provisioning disabled." >&2
  exit 0
fi
DATABASE_MODE="${HYPERCRAWL_DATABASE_MODE:-external}"
OUTPUT_FILE="${DATABASE_URL_OUTPUT_FILE:?DATABASE_URL_OUTPUT_FILE is required}"
RUNTIME_URL="${DATABASE_URL:-${HYPERCRAWL_DATABASE_URL:-}}"
if [ -n "${DATABASE_URL:-}" ] && [ -n "${HYPERCRAWL_DATABASE_URL:-}" ] \
  && [ "$DATABASE_URL" != "$HYPERCRAWL_DATABASE_URL" ]; then
  fail "Configured database URLs disagree"
fi
case "$DATABASE_MODE" in
  external)
    [ -n "$RUNTIME_URL" ] || fail "An external runtime database URL is required"
    case "$RUNTIME_URL" in postgres://*|postgresql://*) ;; *) fail "Invalid PostgreSQL URL" ;; esac
    [[ "$RUNTIME_URL" != *$'\n'* && "$RUNTIME_URL" != *$'\r'* ]] || fail "Database URL contains a line break"
    ;;
  local)
    [ -z "$RUNTIME_URL" ] || fail "Local provisioning would replace a configured database"
    [ "$EUID" -eq 0 ] || fail "Local provisioning requires root"
    SERVICE_USER="${HYPERCRAWL_USER:-hypercrawl}"
    [[ "$SERVICE_USER" =~ ^[a-z_][a-z0-9_-]{0,30}$ ]] || fail "Invalid service username"
    case "$SERVICE_USER" in
      root|postgres|hypercrawl_owner|hypercrawl_service|hypercrawl_app) fail "Reserved service username" ;;
    esac
    ;;
  *) fail "HYPERCRAWL_DATABASE_MODE must be external or local" ;;
esac
# Validate output before any package or database mutation. Reject writable parents
# and symlinks, including ancestors; replacement uses a private, atomic tempfile.
python3 - "$OUTPUT_FILE" <<'PY'
import os, pathlib, stat, sys
path = pathlib.Path(sys.argv[1])
try:
    if not path.is_absolute(): raise ValueError()
    for item in [path, *path.parents]:
        if item.is_symlink(): raise ValueError()
    directory = path.parent
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    for item in [directory, *directory.parents]:
        info = item.stat()
        # A sticky temporary root is acceptable; our own directory stays private.
        if info.st_uid != os.geteuid() and info.st_uid != 0: raise ValueError()
        if item == directory and info.st_mode & 0o022: raise ValueError()
        if info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX: raise ValueError()
    if path.exists() and not path.is_file(): raise ValueError()
except (OSError, ValueError):
    sys.exit("ERROR: Database output requires a trusted private directory")
PY
if [ "$DATABASE_MODE" = local ]; then
  id "$SERVICE_USER" >/dev/null 2>&1 || fail "Service OS user is missing"
  RUNTIME_UID="$(id -u "$SERVICE_USER" 2>/dev/null)" || fail "Service OS identity lookup failed"
  [[ "$RUNTIME_UID" =~ ^[0-9]+$ && "$RUNTIME_UID" -ne 0 ]] || fail "Service OS user must not have UID zero"
  if ! command -v psql >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -y >/dev/null 2>&1 || fail "PostgreSQL package update failed"
    apt-get install -y --no-install-recommends postgresql postgresql-client >/dev/null 2>&1 \
      || fail "PostgreSQL package install failed"
  fi
  systemctl enable postgresql >/dev/null 2>&1 || fail "PostgreSQL enable failed"
  systemctl start postgresql >/dev/null 2>&1 || fail "PostgreSQL start failed"
  sudo -u postgres psql -v ON_ERROR_STOP=1 -v runtime_role="$SERVICE_USER" >/dev/null 2>&1 <<'SQL' \
    || fail "Local PostgreSQL role provisioning failed"
SELECT set_config('hypercrawl.runtime_role', :'runtime_role', false);
DO $$ DECLARE login_name text := current_setting('hypercrawl.runtime_role'); BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hypercrawl_owner') THEN
    CREATE ROLE hypercrawl_owner NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hypercrawl_service') THEN
    CREATE ROLE hypercrawl_service NOLOGIN BYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hypercrawl_app') THEN
    CREATE ROLE hypercrawl_app NOLOGIN NOINHERIT;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname IN
    ('hypercrawl_owner', 'hypercrawl_service', 'hypercrawl_app') AND
    (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication
      OR rolbypassrls <> (rolname = 'hypercrawl_service')
      OR (rolname = 'hypercrawl_app' AND rolinherit)))
    OR EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles u ON u.oid = m.member
      WHERE u.rolname IN ('hypercrawl_owner', 'hypercrawl_service', 'hypercrawl_app')) THEN
    RAISE EXCEPTION 'Canonical database roles have unexpected privileges';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = login_name) THEN
    EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT', login_name);
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = login_name AND
    (NOT rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR rolinherit))
    OR EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
      JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = login_name
      AND (r.rolname NOT IN ('hypercrawl_app', 'hypercrawl_service') OR m.admin_option
        OR COALESCE((to_jsonb(m)->>'inherit_option')::boolean, u.rolinherit)
        OR NOT COALESCE((to_jsonb(m)->>'set_option')::boolean, true))) THEN
    RAISE EXCEPTION 'Existing runtime login has unexpected privileges';
  END IF;
END $$;
GRANT hypercrawl_service, hypercrawl_app TO :"runtime_role";
SELECT 'CREATE DATABASE hypercrawl OWNER hypercrawl_owner'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'hypercrawl') \gexec
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba
    WHERE d.datname = 'hypercrawl' AND r.rolname = 'hypercrawl_owner') THEN
    RAISE EXCEPTION 'Existing database has unexpected owner';
  END IF;
END $$;
SQL
  RUNTIME_URL="postgresql://${SERVICE_USER}@/hypercrawl?host=/var/run/postgresql"
fi
[[ "$RUNTIME_URL" != *$'\n'* && "$RUNTIME_URL" != *$'\r'* ]] || fail "Database URL contains a line break"
umask 077
TEMP_FILE="$(mktemp "$(dirname "$OUTPUT_FILE")/.database-url.XXXXXX")"
trap 'rm -f -- "$TEMP_FILE"' EXIT
printf '%s\n' "$RUNTIME_URL" > "$TEMP_FILE"
mv -f -- "$TEMP_FILE" "$OUTPUT_FILE"
trap - EXIT
echo "Database connection configured." >&2
