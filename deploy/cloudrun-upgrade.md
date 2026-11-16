# Upgrade the legacy HyperCrawl Cloud Run database

Use this only for a dedicated HyperCrawl database with a validated migration journal.
The tool audits by default. It does not fetch credentials, create an account, decrypt a
session, rewrite a proxy, or enable Instagram.

## Why the compatibility step exists

The original Cloud Run deployment used `hypercrawl_app` as a privileged login and
table owner. Current releases require that name to be a constrained **NOLOGIN**
application role. Keeping it as owner would also defeat credential-column revokes.

`packages/db/scripts/upgrade-legacy-cloudrun.ts` keeps the canonical role's identity
and existing policy references. It transfers only the dedicated database's
`hypercrawl`/`drizzle` objects and known public helper functions to the separate
`hypercrawl_owner` NOLOGIN role, removes the legacy app role's elevated membership,
and makes the app role NOLOGIN/NOINHERIT. The restricted runtime login receives
only `hypercrawl_service` and `hypercrawl_app` membership with no inherited or admin
privileges. Existing passwords are never read or rewritten.

The separate migration administrator retains ADMIN and SET access to
`hypercrawl_owner`, with inheritance disabled on every owner membership. This
explicit maintenance access appears in the audit plan and applied report; it is
never granted to the runtime login. Temporary access to the legacy app role is
restored to its exact original state before commit.

Retiring the old login is deliberate. Inventory its consumers and stop new requests
using that credential first. The apply path requires a separate migration
administrator, zero other active legacy-login sessions, and an explicit retirement
flag. Do not use the old app login or the running service account as the migration
administrator. Supply the administrator connection through
`HYPERCRAWL_MIGRATION_DATABASE_URL` in the process environment, from the operator's
approved secret mechanism; never print it or put it in arguments.

## Audit the exact release and database

Run from a clean checkout/archive of the reviewed release with its dependencies
installed. The migration manifest, bootstrap SQL and tool itself are hashed into
the plan; editing any of them invalidates an earlier confirmation.

```bash
node --import tsx packages/db/scripts/upgrade-legacy-cloudrun.ts \
  --database hypercrawl --runtime-role hypercrawl_runtime_service
```

The JSON report contains the connected database and actor, applied and pending
migration names, fixed diagnostics, and `planHash`. It contains no connection
string, account data, proxy, session ciphertext or password.

The audit refuses an unknown/non-prefix journal, a different database, unexpected
role privileges, ownership outside the dedicated schemas/known helpers, or legacy
role dependencies in another database. Resolve every reported issue before apply.
Do not edit journal hashes to make a failed audit pass.

On Cloud SQL, the `postgres` administrator may have no access to the legacy
schemas despite CREATEROLE. Add `--temporary-access` only when deliberately
rehearsing the required membership grants. That audit uses one transaction,
grants access only to the existing app/owner roles, reads the plan, and always
rolls back. It performs no migration or data changes. The apply command must use
the same option to reproduce the reviewed plan. PostgreSQL independently checks
each grant; CREATEROLE alone is not treated as authority. The known Cloud SQL
database owner `cloudsqlsuperuser` is accepted only when the administrator
inherits its ownership rights.

```bash
node --import tsx packages/db/scripts/upgrade-legacy-cloudrun.ts \
  --database hypercrawl --runtime-role hypercrawl_runtime_service --temporary-access
```

For the legacy four-entry journal, migration `0004` is still pending even when
tables were moved manually into `hypercrawl`. That migration is idempotent and must
run normally before `0005` through the release's final migration.

## Apply only the reviewed plan

After a restorable database backup and the consumer cutover are confirmed, use the
fresh `planHash` from the audit:

```bash
node --import tsx packages/db/scripts/upgrade-legacy-cloudrun.ts \
  --database hypercrawl --runtime-role hypercrawl_runtime_service \
  --temporary-access --apply --confirm-plan REVIEWED_PLAN_HASH --retire-legacy-app-login
```

One PostgreSQL transaction contains the role/ownership change, both bootstrap
passes, every pending migration and the journal inserts. A per-database advisory
lock and short lock timeout prevent concurrent application. Existing account and
session rows are locked and fingerprinted inside PostgreSQL before the upgrade;
only hashes leave the database. The tool compares the original columns afterward
and rolls everything back if any existing value changed. In particular, the old
pooled Instagram account is not converted to an organization account and its
session/proxy bytes remain untouched. A later account transition is separate work.

The post-check requires a complete journal, canonical roles and denied application
access to encrypted session/proxy columns and the legacy plaintext proxy column.
Schema ownership transfers before its objects so the new owner has CREATE rights.
Repeat runs are idempotent. If any step
fails, the transaction rolls back; correct the cause and obtain a fresh audit.
After a successful apply, obtain a new audit before any subsequent application.
Do not assume a failed client connection proves the transaction did not commit;
read the journal/role audit first.

## Build and release the actual service

The Cloud Run service and the standalone VM are independent. Use the configured
Cloud Run target; do not apply this release via the VM's systemd runbook.

From the clean source directory for the final reviewed commit:

```bash
gcloud builds submit . --project teamnebula-ai \
  --tag us-central1-docker.pkg.dev/teamnebula-ai/cloud-run-source-deploy/hypercrawl:RELEASE_SHA
```

Record the build ID and resolved image digest. Deploy that digest, preserving
existing IAM, Cloud SQL attachment, service identity and secret versions:

```bash
gcloud run deploy hypercrawl --project teamnebula-ai --region us-central1 \
  --image us-central1-docker.pkg.dev/teamnebula-ai/cloud-run-source-deploy/hypercrawl@sha256:REVIEWED_DIGEST
```

Cloud Run holds `/tmp` in memory, so leftover browser folders count against the instance's limit.
Keep `HYPERCRAWL_BROWSER_TEMP_MAX_AGE_HOURS=1` and `HYPERCRAWL_PROFILE_MIN_FREE_BYTES=0` on the
service. The second stops an in-memory `/tmp` reading as a low disk.

Traffic is pinned to a named revision, so a deploy creates a revision without moving traffic.
Deploy with `--no-traffic --tag <name>`, test the tagged URL, then move traffic with
`gcloud run services update-traffic hypercrawl --to-revisions <revision>=100`, and confirm it
with `gcloud run services describe`. Compare the service template to the serving revision first:
a deploy inherits the template, including settings that never went live.

Keep Instagram disabled until the database, scoped proxy secret, organization
allowlist and authenticated live-view path are verified. The live-view state is
process-local, so its traffic must reach the instance that owns the login. Do not
remove Cloud Run IAM merely to make a browser link work. Preserve the existing
session-encryption key and route through an authenticated application proxy.
For owner login/setup, temporarily use a single instance with CPU allocated
outside requests. Record and restore the service's prior scaling/CPU settings
(currently maxScale 4 with CPU throttling) after the session is durably stored and
the setup flow is complete. This bounded setup requirement should not permanently
reduce the general crawler's capacity.

## Rehearsal

```bash
npm test -- packages/db/src/__tests__/upgrade-legacy-cloudrun.test.ts
npm run typecheck
```

The PostgreSQL 17 tests build the real legacy schema and journal, retain synthetic
encrypted accounts/sessions, run the actual release migrations twice, verify role
and column boundaries, reject unrelated ownership/stale plans, force a late
migration error to prove full rollback, and exercise a non-superuser administrator
with existing and newly created owner roles. A skipped Docker suite is not a rehearsal.
