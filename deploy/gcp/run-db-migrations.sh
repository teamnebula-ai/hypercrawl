#!/usr/bin/env bash
#
# Run schema changes from a root-owned checkout pinned to one commit. The
# service account never executes this script and never receives the migration
# database URL.
set -euo pipefail

HYPERCRAWL_USER="${HYPERCRAWL_USER:-hypercrawl}"
MIGRATION_SOURCE_DIR="${MIGRATION_SOURCE_DIR:?MIGRATION_SOURCE_DIR is required}"
MIGRATION_COMMIT="${MIGRATION_COMMIT:?MIGRATION_COMMIT is required}"
MIGRATION_RELEASE_ROOT="${MIGRATION_RELEASE_ROOT:-/run}"

if [[ ! "${MIGRATION_COMMIT}" =~ ^[0-9a-f]{40,64}$ ]]; then
  echo "ERROR: MIGRATION_COMMIT must be a full Git object ID" >&2
  exit 1
fi

if [ "${MIGRATION_SOURCE_TRUST_CHECK:-1}" = "1" ]; then
  if [ "$(stat -c '%u' "${MIGRATION_SOURCE_DIR}")" != "0" ]; then
    echo "ERROR: migration source must be owned by root" >&2
    exit 1
  fi
  if find "${MIGRATION_SOURCE_DIR}" \( ! -user root -o -perm /022 \) -print -quit | grep -q .; then
    echo "ERROR: migration source contains non-root-owned or writable paths" >&2
    exit 1
  fi
fi

RESOLVED_COMMIT="$(git -C "${MIGRATION_SOURCE_DIR}" rev-parse "${MIGRATION_COMMIT}^{commit}")"
if [ "${RESOLVED_COMMIT}" != "${MIGRATION_COMMIT}" ]; then
  echo "ERROR: migration source does not contain the pinned commit" >&2
  exit 1
fi

MIGRATION_RELEASE_DIR="$(mktemp -d "${MIGRATION_RELEASE_ROOT%/}/hypercrawl-migrate.XXXXXX")"
cleanup_migration_release() { rm -rf -- "${MIGRATION_RELEASE_DIR}"; }
trap cleanup_migration_release EXIT

git -C "${MIGRATION_SOURCE_DIR}" archive "${MIGRATION_COMMIT}" \
  | tar -x -C "${MIGRATION_RELEASE_DIR}"
( cd "${MIGRATION_RELEASE_DIR}" && npm ci --ignore-scripts )
chmod -R a+rX "${MIGRATION_RELEASE_DIR}"

if [ "${DATABASE_IS_EXTERNAL}" -eq 1 ]; then
  if [ -z "${HYPERCRAWL_DATABASE_ADMIN_URL:-}" ]; then
    echo "ERROR: external migrations require HYPERCRAWL_DATABASE_ADMIN_URL" >&2
    exit 1
  fi
  REPO_DIR="${MIGRATION_RELEASE_DIR}" DATABASE_URL="${DATABASE_URL}" \
    HYPERCRAWL_BOOTSTRAP_FIREBASE_UID="${HYPERCRAWL_BOOTSTRAP_FIREBASE_UID}" \
    MIGRATION_DATABASE_URL="${HYPERCRAWL_DATABASE_ADMIN_URL}" \
    bash "${MIGRATION_RELEASE_DIR}/deploy/gcp/db-migrate.sh"
else
  LOCAL_ADMIN_DATABASE_URL="postgresql://postgres@/hypercrawl?host=/var/run/postgresql"
  export HOME=/var/lib/postgresql
  export REPO_DIR="${MIGRATION_RELEASE_DIR}" DATABASE_URL
  export HYPERCRAWL_BOOTSTRAP_FIREBASE_UID
  export MIGRATION_DATABASE_URL="${LOCAL_ADMIN_DATABASE_URL}"
  export SKIP_RUNTIME_PREFLIGHT=1
  sudo -u postgres \
    --preserve-env=HOME,REPO_DIR,DATABASE_URL,HYPERCRAWL_BOOTSTRAP_FIREBASE_UID,MIGRATION_DATABASE_URL,SKIP_RUNTIME_PREFLIGHT \
    bash "${MIGRATION_RELEASE_DIR}/deploy/gcp/db-migrate.sh"
  export PGDATABASE="${DATABASE_URL}"
  sudo -u "${HYPERCRAWL_USER}" --preserve-env=PGDATABASE \
    psql -v ON_ERROR_STOP=1 <<'SQL'
SET ROLE hypercrawl_service;
RESET ROLE;
SET ROLE hypercrawl_app;
RESET ROLE;
SQL
fi

unset HYPERCRAWL_DATABASE_ADMIN_URL
cleanup_migration_release
trap - EXIT
