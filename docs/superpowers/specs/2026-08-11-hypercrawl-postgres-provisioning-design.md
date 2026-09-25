# Postgres Provisioning for the GCP Deploy — Design

**Status:** approved in-session 2026-08-11
**Implements:** Milestone 0 of [`2026-08-07-native-platform-providers-design.md`](./2026-08-07-native-platform-providers-design.md)
**Gate:** `track=true` works against `hypercrawl-vm`.

## Goal

Provision the Postgres database the GCP deploy has always assumed and never had, wire it into
`hypercrawl.service`, and run the existing schema against it. Milestone 0 blocks Milestone 3 (run
primitives) and Milestone 4 (the scheduled-recrawl → change-detect → webhook loop that motivated
the platform-providers project), so the database chosen here has to carry `runs`, `datasets`,
`dataset_items`, `schedules`, `webhooks`, `webhook_deliveries`, and `platform_accounts` — not just
today's `crawl_snapshots`.

## Current state

The following production paths use the service connection, directly or through a store. Optional
paths are wired only when `DATABASE_URL` is present; required CLI operations fail explicitly and
authenticated `/v1/*` routes are unavailable without it:

| Capability | Gate |
|---|---|
| Learned API templates / registry | `Registry`, lazy `getDb()` |
| Capability memory (ladder tier stats) | `CapabilityMemory` |
| Stateful change tracking (`track=true`) | `SnapshotStore` |
| Encrypted saved login sessions | `SessionStore` |
| Native platform-account pool | `AccountStore` |
| REST API-key authentication and API-key CLI | `ApiKeyStore` |

`deploy/gcp/vm-startup.sh` writes a systemd unit with exactly three `Environment=` lines
(`HYPERCRAWL_GCP_PROJECT`, `HYPERCRAWL_HTTP_HOST`, `HYPERCRAWL_HTTP_PORT`). There is no
`EnvironmentFile=`, no `DATABASE_URL`, and no mechanism to deliver one. Secret Manager is used at
runtime for browser *sessions* (`packages/cli/src/secrets.ts`), not for environment configuration.

So stateful change tracking is inert in production today. The feature shipped, the storage never did.

## Two defects on the fresh-provision path

Both are load-bearing for Milestone 0 and neither is reachable from the test suite as written.

### 1. The documented bootstrap order cannot work

`packages/db/scripts/apply-rls.ts` and the runbook both instruct:

```
npm run db:migrate        # creates tables + policies
npm run db:rls-bootstrap  # creates roles + helper + revokes
```

Migration `0000_conscious_pretty_boy.sql` ends with six statements of the form:

```sql
CREATE POLICY "hc_registry_entries" ON "registry_entries"
  AS PERMISSIVE FOR ALL TO "hypercrawl_app" ...
```

`hypercrawl_app` is declared `.existing()` in `packages/db/src/_roles.ts` and explicitly excluded
from generation in `drizzle.config.ts`, so no migration creates it. Against a fresh database
`db:migrate` therefore fails at the first `CREATE POLICY` with `role "hypercrawl_app" does not
exist`.

The only code that has ever run this path is `packages/registry/src/test-helpers.ts`, which does
something different and correct:

```
bootstrap (roles) → migration (tables + policies) → bootstrap (column REVOKEs)
```

The double pass is required, not incidental. On the first pass `fn_grant_select_except` returns
early because its target columns do not exist yet; the second pass applies the column-level
`REVOKE`s once the tables are there. This ordering is documented nowhere outside that test helper.

**Resolution:** make the double pass the documented, scripted order, and say why in
`apply-rls.ts` and the runbook.

### 2. `BYPASSRLS` is expected to be refused on Cloud SQL

`rls_bootstrap.sql` creates `hypercrawl_service` with `NOLOGIN BYPASSRLS`. Setting that attribute
requires a true superuser. Cloud SQL's `postgres` user is a member of `cloudsqlsuperuser` and is
not a true superuser, so the statement is expected to fail — **expected, not yet measured**; the
instance to test against does not exist yet, and confirming it is an open item below. The design
holds either way, because the resolution removes the dependency on the attribute rather than
working around a specific error.

The test suite could not have caught this in any case, because testcontainers hands out a real
superuser — `test-helpers.ts` says so directly: *"BYPASSRLS == superuser here."*

The schema makes the attribute unnecessary. RLS is `ENABLE`, never `FORCE`, and every policy targets
`hypercrawl_app` alone. A table **owner** therefore bypasses RLS for free. Connecting the service as
the role that owns the schema gives exactly the access `BYPASSRLS` was there to provide.

**Resolution:** the service connects as the schema owner. `hypercrawl_service` and `hypercrawl_app`
are still created as NOLOGIN privilege containers so the policy DDL resolves, and `apply-rls.ts`
degrades with a warning when `BYPASSRLS` is refused rather than aborting the bootstrap.

## Architecture

### Database

Cloud SQL for PostgreSQL 16 in `hypercrawl-neb`, region `us-central1`, colocated with the VM.
Smallest usable Enterprise tier; resizable without a data migration if `dataset_items` grows.

Alternatives considered and rejected:

- **Neon.** Cheaper at rest and offers branching to rehearse migrations. Rejected in favor of
  keeping the data plane inside the same GCP project as the VM, its service account, and its
  secrets.
- **Postgres on `hypercrawl-vm`.** Free and fastest. Rejected because the runbook treats the VM as
  disposable — "simply recreate the VM to re-run startup" is a documented operation, and it would
  destroy the durable run, schedule, and webhook-delivery state Milestones 3–5 put there. The
  `e2-medium` also already runs Chromium under Xvfb alongside Node.

### Connectivity

Private IP only, over service-networking VPC peering. The VM already sits in that VPC, so it
reaches the instance directly: no Cloud SQL Auth Proxy daemon, no authorized-network list to
maintain as IPs change, and no public surface on the database.

The tradeoff is that the instance is unreachable from the Mac. Migrations run from the VM, which
matches how every other deploy step for this service already works. The Auth Proxy remains the
documented escape hatch for ad-hoc access and is not installed by default.

### Roles and connection strings

One LOGIN user owns the schema, runs migrations, and is what the service connects as. Owner-bypass
covers RLS per the reasoning above.

Only `DATABASE_URL` is wired. `APP_DATABASE_URL` stays unset: no production package calls
`withTenantContext`. MCP requests use the configured tenant default, while authenticated REST
requests derive a tenant from the API key and carry it in request context; either way, repositories
pass the tenant ID explicitly and use the service connection. Wiring an app-role connection nothing
calls would be dead configuration that implies an RLS isolation guarantee the data path does not
currently use.

### Environment delivery

`DATABASE_URL` is stored in Secret Manager, where the VM's service account already holds
`roles/secretmanager.secretAccessor`. `vm-startup.sh` materializes `/etc/hypercrawl/env` at mode
0600 owned by the service user, and the systemd unit gains `EnvironmentFile=-/etc/hypercrawl/env`.
The leading `-` keeps the service bootable when the file is absent, preserving the existing
degrade-without-a-database behavior instead of turning a missing secret into a crash loop.

`HYPERCRAWL_TENANT_ID` is set explicitly in the same file rather than riding the `'local'` default,
so the seeded tenant and the running service cannot drift apart.

### Seed

The tenant-owned tables, including `registry_entries`, `capability_memory`, `crawl_snapshots`,
`sessions`, `api_keys`, and `platform_accounts`, carry a foreign key to `tenants`. Without a row
whose `id` matches the configured or API-key-derived tenant, writes fail on that constraint — the
failure mode is a fully provisioned database that rejects stateful traffic. The initial tenant seed
is idempotent and runs after the bootstrap/migrate sequence; provisioning additional REST tenants
must likewise create their tenant (and user) rows before minting an API key.

### TLS

`packages/db/src/client.ts` decides SSL by substring:

```ts
return connStr.includes("supabase.com") || connStr.includes("pooler.supabase");
```

Any other managed Postgres falls to `ssl: undefined`. `pg-connection-string` does parse
`sslmode=require` from the URL, so the connection string can carry the intent, but an explicit
`ssl` key in the pool config sits alongside that parse and the interaction must be verified rather
than assumed. The heuristic is replaced with logic that lets the connection string decide and
treats an explicit override as opt-in. `apply-rls.ts` carries a copy of the same substring test and
gets the same treatment.

## Changes

**Infrastructure** — `deploy/gcp/bootstrap.sh` gains idempotent steps for the private-services IP
range, the VPC peering, the instance, the database, and the owning user, matching the
check-before-create style already used throughout that script.

**Code**

| File | Change |
|---|---|
| `packages/db/scripts/apply-rls.ts` | Documented order corrected to bootstrap → migrate → bootstrap; tolerate refused `BYPASSRLS`; drop the Supabase substring test |
| `packages/db/src/client.ts` | Replace `needsSsl()` with connection-string-driven TLS |
| `packages/db/drizzle/rls_bootstrap.sql` | Comment the double-pass contract and the owner-bypass rationale |
| `deploy/gcp/vm-startup.sh` | Write `/etc/hypercrawl/env` from Secret Manager; add `EnvironmentFile=` |
| `deploy/gcp/bootstrap.sh` | Provision Cloud SQL |
| `deploy/gcp/README.md` | Database provisioning, migration runbook, Auth Proxy escape hatch |
| `README.md` | State that DB-backed capabilities require `DATABASE_URL` |

## Testing

Provisioning is infrastructure and is verified by the gate below, not by unit tests. The code
changes are all covered by the existing testcontainers harness in
`packages/registry/src/test-helpers.ts`:

- Bootstrap ordering: assert a fresh database survives bootstrap → migrate → bootstrap, and that
  the documented-but-broken order fails with the role error — the second assertion is what stops
  the ordering regressing.
- `BYPASSRLS` degradation: run the bootstrap as a non-superuser and assert it completes with a
  warning and that the owner still reads and writes every table.
- TLS: assert a connection string carrying `sslmode=require` is not silently downgraded.

## Verification gate

1. `hypercrawl_setup` on the deployed server reports the database configured.
2. A crawl with `track=true` returns `tracking.firstRun: true` and persists a baseline.
3. A second crawl of the same stream returns a populated `changes` and `saved`.
4. `hypercrawl_acquire` against a learned domain reads its template from the registry rather than
   relearning, confirming the registry path and not just the snapshot path.

## Open items to confirm during implementation

These are measured, not assumed, and the spec is updated with the findings:

- Exact Cloud SQL tier and monthly cost at the chosen size.
- Whether Cloud SQL refuses `BYPASSRLS` as expected, and its exact error.
- Whether an explicit `ssl` key in the pool config overrides the `sslmode` parsed from the
  connection string.

## Out of scope

Milestone 3's run primitives and their schema; monitor throttling; the `artifacts` blob store;
migrating the MCP server's data path onto `withTenantContext`. Each is its own milestone.
