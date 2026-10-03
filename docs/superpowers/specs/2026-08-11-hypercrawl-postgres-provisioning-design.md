# Postgres Provisioning for the GCP Deploy — Design Record

**Status:** historical Cloud SQL proposal approved in-session on 2026-08-11; documentation review updated 2026-10-01.
**Related milestone:** Milestone 0 of [native platform providers](./2026-08-07-native-platform-providers-design.md).
**Scope of this PR:** design and setup documentation. It creates no database or cloud resource.

## Historical goal and current configuration

The August 11 investigation sought durable Postgres storage for the GCP deployment. The
proposed Cloud SQL instance would support the existing registry and snapshots, then future
runs, datasets, schedules, webhook delivery, and platform accounts.

A read-only production runtime inspection on October 1 found `DATABASE_URL` configured,
classified its provider as Neon, and confirmed an explicit `HYPERCRAWL_TENANT_ID`. That
inspection checked configuration presence and provider class. It did not validate migrations,
permissions, table contents, or a fresh database-backed operation. The earlier assertion that
production has no database no longer describes the inspected deployment. Cloud SQL is a
historical alternative, not a prerequisite for the current Neon configuration.

The checked-in [GCP startup script](../../../deploy/gcp/vm-startup.sh) supplies four
`Environment=` values and no `EnvironmentFile=`. The
[bootstrap script](../../../deploy/gcp/bootstrap.sh) does not provision a database. Operators
can configure an existing deployment through environment files or systemd drop-ins outside
these scripts; source configuration alone cannot establish the running service's environment.
[Secret Manager helpers](../../../packages/cli/src/secrets.ts) handle session secrets and
plain-string secrets, but the startup script does not load `DATABASE_URL` through them.

## Database-backed capabilities

The service connection supports these stores:

| Capability | Source and behavior |
|---|---|
| Learned API templates / registry | `Registry` uses lazy `getDb()`; database access requires `DATABASE_URL` |
| Capability memory | MCP acquisition wires `CapabilityMemory` when `DATABASE_URL` exists |
| Stateful `track=true` crawl baselines | `SnapshotStore`; missing storage returns `tracking.error` and `saved: false` |
| Encrypted saved login sessions | `SessionStore`; requires database storage and `SESSION_ENC_KEY` |
| Native platform-account pool | `AccountStore`; requires database storage and `SESSION_ENC_KEY` |
| API-key authentication and CLI | `ApiKeyStore`; API-key CLI requires `DATABASE_URL`; REST auth reports unavailable storage without a key store |

Optional wiring does not make an unusable connection healthy. A configured URL can still
fail on connectivity, missing tables, privileges, or tenant foreign keys. The service must
exercise storage before an operator claims that a database-backed feature works.

## Fresh-database bootstrap contract

[Migration 0000](../../../packages/db/drizzle/0000_conscious_pretty_boy.sql) creates six policies
that reference `hypercrawl_app` and `current_tenant_id()`. The role is declared `.existing()`
in [the role definitions](../../../packages/db/src/_roles.ts), and
[Drizzle configuration](../../../packages/db/drizzle.config.ts) excludes role creation.
Running migrations before the bootstrap therefore lacks policy prerequisites in a fresh DB.

The [registry test helper](../../../packages/registry/src/test-helpers.ts) uses:

```text
bootstrap (roles + helper) → migrations (tables + policies + schema move) → bootstrap (grants + restrictions)
```

The test helper reads all numbered SQL filenames, including 0004. Drizzle's
[migration journal](../../../packages/db/drizzle/meta/_journal.json) lists only 0000 through
0003, so `db:migrate` does not perform the schema move. For a fresh **dedicated HyperCrawl
database**, run from the repository root with PostgreSQL's `psql` client installed:

```bash
export DATABASE_URL='postgresql://.../hypercrawl_db'
npm run db:rls-bootstrap --workspace @hypercrawl/db
npm run db:migrate --workspace @hypercrawl/db
psql -X "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/db/drizzle/0004_hypercrawl_schema.sql
npm run db:rls-bootstrap --workspace @hypercrawl/db
```

The [DB package](../../../packages/db/package.json) owns these commands; the root package
has no `db:*` scripts. The explicit `psql` step applies 0004 to move the dedicated database's
tables into `hypercrawl`; `-X` ignores a local psql startup file, and `ON_ERROR_STOP` stops on
a SQL error. The second bootstrap applies credential-column restrictions after the tables
exist in that schema. Its `fn_grant_select_except` helper returns before the target columns exist on
the first pass. The bootstrap now creates the `hypercrawl` schema itself, so the first pass
can grant against that schema before migrations run.

Keep the default search path during historical migrations: 0000 through 0003 create
unqualified tables and reference `public.tenants`. Set the seed connection's search path
only after the migrations move the tables into `hypercrawl`, as the test helper does.
Create the configured tenant row, and the matching user row before minting an API key.
Additional authenticated tenants need their own rows before they write tenant-owned data.

The comments in [apply-rls.ts](../../../packages/db/scripts/apply-rls.ts) and
[rls_bootstrap.sql](../../../packages/db/drizzle/rls_bootstrap.sql) describe this order too.
Integrating the schema move into the migration runner and adding a provisioning wrapper
remain implementation work outside this documentation PR.

### Existing host databases

The sequence above assumes a dedicated database. Migration 0004 checks for
`public.registry_entries` and `public.capability_memory` before moving nine tables, but the
preceding historical migrations can create both markers while reusing existing host tables
such as `public.users`. That marker check cannot establish ownership of those other tables.
A host integration must preserve its public tables through an appropriate migration path
before it applies these historical files. The runtime's `hypercrawl` schema and scoped grants
do not by themselves make fresh shared-database provisioning safe.

## Historical Cloud SQL proposal

The sections below retain the August design choices. They describe proposed implementation;
this PR does not apply them to production or replace the configured Neon database.

### Database and connectivity

The proposal selected Cloud SQL for PostgreSQL 16 in project `hypercrawl-neb`, region
`us-central1`, near the VM. The exact tier and cost require confirmation before provisioning.
The original tradeoff favored the existing GCP project over Neon and avoided storing durable
run state on a disposable crawler VM. Those choices need reassessment if an operator considers
moving the current database.

Private-IP connectivity would use service-networking VPC peering after verifying the VM's
network. Migrations could run from a VM with that private route. An Auth Proxy does not
create VPC connectivity; a Mac would need an authorized network path such as a VPN or a
bastion tunnel to reach a private-only instance.

### Roles and tenancy

The current bootstrap creates `hypercrawl_service NOLOGIN BYPASSRLS`. PostgreSQL requires
superuser authority to set `BYPASSRLS`. The August proposal expected Cloud SQL's managed
administrator to refuse it, but no Cloud SQL refusal measurement accompanies this record.
A real-superuser testcontainer does not establish managed-provider compatibility.

The proposed alternative would run migrations and the service as the **table-owning** login.
Current migrations enable RLS without `FORCE ROW LEVEL SECURITY`, so a table owner bypasses
those policies. Schema ownership alone does not grant that bypass. Bootstrap implementation
would still create the `hypercrawl_app` privilege role and helper before policy DDL, handle
managed-role limitations, then prove the owner's access in a provider-compatible test.
The current bootstrap does not catch a refused `BYPASSRLS` statement and continue.

The proposal would configure `DATABASE_URL` without a separate `APP_DATABASE_URL`. The
production callers inspected in this review use service-backed repositories with explicit
tenant IDs; they do not call `withTenantContext()`. HTTP callers derive tenancy from
credentials, while a service caller can use the configured tenant default. An owner connection
therefore depends on verified tenant resolution and repository predicates. It does not provide
app-role RLS isolation. Moving the request data path to `withTenantContext()` requires its own
implementation and cross-tenant tests.

### Environment delivery and seeds

A future Cloud SQL implementation could store its connection string in Secret Manager and
load `/etc/hypercrawl/env` with mode 0600 for the service user. The proposal would add an
`EnvironmentFile=` and an explicit `HYPERCRAWL_TENANT_ID`, then seed that tenant after the
bootstrap/migration sequence. A missing database must remain visible through setup and
operation errors. Do not infer healthy storage from a bootable process or an optional
`EnvironmentFile=-...` entry.

### TLS

The service [client](../../../packages/db/src/client.ts) and bootstrap use
[isSupabaseConnectionString](../../../packages/db/src/connection.ts), which parses the URL
hostname and identifies Supabase. The August substring-based `needsSsl()` example is stale.
Current callers pass `{ rejectUnauthorized: false }` for Supabase and `ssl: undefined` for
other providers.

Before changing TLS configuration, test the installed `pg` driver's handling of URL
`sslmode`, explicit pool options, and provider certificates. A provider-specific replacement
must preserve required encryption and the chosen certificate-validation policy. This PR
does not replace the TLS logic or claim a measured Cloud SQL connection.

## Proposed implementation and validation

Any later Cloud SQL change would need its own reviewed implementation: provider provisioning
and cost approval, role/bootstrap compatibility, connection/TLS tests, tenant seeds, deployment
environment delivery, and an operator runbook. The existing test helper covers the successful
superuser bootstrap sequence; it does not prove Cloud SQL permissions or all proposed TLS cases.

A provider implementation should add targeted checks for:

- A fresh dedicated database completing bootstrap → migrate → bootstrap, plus a failure test
  for migration-first policy prerequisites.
- A non-superuser bootstrap and table-owner read/write access when `BYPASSRLS` is unavailable.
- Required TLS and certificate behavior with the installed driver.
- Tenant and user seed idempotency, plus isolation between authenticated tenants.

## Runtime verification gate

For the configured database, use an authorized test tenant and controlled crawl target:

1. Check the running service's configuration and setup report. These establish configuration,
   not successful storage.
2. Crawl a new stream with `hypercrawl_crawl_site` and `track=true`; require
   `tracking.firstRun: true`, `tracking.saved: true`, and no `tracking.error`.
3. Crawl that stream again; require `tracking.firstRun: false`, a populated changes tally,
   `tracking.saved: true`, and no `tracking.error`.
4. Verify a learned registry template persists and a later acquisition reads it. Exercise
   other storage-backed capabilities before claiming their runtime proof.

No new Cloud SQL instance, migration execution, production write, or successful runtime
verification gate forms part of this documentation PR.
