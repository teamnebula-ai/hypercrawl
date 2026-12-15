#!/bin/sh
# Usage: setup-arm-db.sh <checkout-root> <psql-url>
# Applies a checkout's own drizzle migrations (journal order) to an empty database, so the
# acquire ladder of that checkout has the registry it needs. Throwaway local Postgres only.
set -e
ROOT="$1"; URL="$2"
D="$ROOT/packages/db/drizzle"
db() {
  psql -v ON_ERROR_STOP=1 -q "$URL" "$@" >/dev/null
}
db -f "$D/rls_bootstrap.sql"
tags=$(node -e 'for (const entry of require(require("path").resolve(process.argv[1])).entries) console.log(entry.tag)' "$D/meta/_journal.json")
while IFS= read -r tag; do
  db -f "$D/$tag.sql"
done <<EOF
$tags
EOF
db -f "$D/rls_bootstrap.sql"
db -c "insert into hypercrawl.tenants (id,name,slug) values ('local','local','local') on conflict do nothing"
echo "migrated $ROOT"
