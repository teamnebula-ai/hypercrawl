# Plan 2 — Run Primitives (Postgres in prod, runs, datasets, schedules, webhooks)

Implements milestones 0, 3, and 4 of the approved design
[`2026-08-07-native-platform-providers-design.md`](../specs/2026-08-07-native-platform-providers-design.md).
Closes the Tier-1 gap from the 2026-08-20 HyperCrawl-vs-Apify analysis: HyperCrawl returns
every crawl result inline over MCP and persists nothing — no run history, no result store, no
scheduler, no webhooks.

## Scope

In:

- **Milestone 0** — Postgres provisioned in the GCP deploy; migrations + RLS bootstrap + tenant
  seed run on deploy. Fixes today's silent degradation of registry, capability memory, and change
  tracking (all env-gated on `DATABASE_URL`, which the deploy never sets).
- **Milestone 3** — `runs`, `datasets`, `dataset_items`; a `FOR UPDATE SKIP LOCKED` claim queue; an
  in-process executor that runs a queued crawl async and lands it in a dataset.
- **Milestone 4** — `schedules`, `webhooks`, `webhook_deliveries`; a scheduler tick that turns a due
  cron schedule into a run; a delivery worker that POSTs HMAC-signed payloads with backoff.

Out (later plans, named so they are not re-proposed here): `monitors` (change-watch lifecycle),
`platform_accounts` / account pool (milestone 5), `artifacts` blob store + browser primitives
(milestone 8), per-request tenant derivation (`TODO P1`), REST façade.

## Design constraints carried from the spec

- Every table: `tenant_id text` column, `.enableRLS()`, one `pgPolicy` comparing
  `tenant_id = current_tenant_id()`, snake_case DB names. Identical to the seven existing tables.
- Stores follow the `SnapshotStore` pattern: constructor takes an optional injected service `Db`,
  defaults to lazy `getDb()`, filters `tenant_id` explicitly in code (service role is BYPASSRLS).
- `SKIP LOCKED` makes N workers correct for any N including N=1 in-process. Ship the executor
  in-process inside `hypercrawl.service`; a separate worker unit is a later systemd change, not a
  rewrite.
- The scheduler is a tick that makes scheduled work runnable, not a polling cron that wakes a
  machine to check for work — it is allowed under the workspace no-polling-cron rule.
- Runs retry at most twice (`attempt` column); a third failure is terminal.
- Webhook backoff schedule: 1m, 5m, 25m, 2h, 10h — five attempts, then `failed`. Deliveries are
  recorded, not fire-and-forget, so a missed alert is diagnosable.
- Everything DB-backed is gated on `DATABASE_URL` and degrades loudly when absent, exactly as
  `SnapshotStore` / `CapabilityMemory` do today.

## Data model (6 tables)

| Table | Key columns |
|---|---|
| `runs` | `id`, `tenant_id`, `kind`, `input` jsonb, `status`(queued/running/succeeded/failed/aborted), `dataset_id`, `cost_usd`, `attempt`, `started_at`, `finished_at`, `error`, `created_at` |
| `datasets` | `id`, `tenant_id`, `name`, `run_id`, `item_count`, `created_at` |
| `dataset_items` | `id`, `tenant_id`, `dataset_id`, `seq`, `data` jsonb, `created_at` |
| `schedules` | `id`, `tenant_id`, `cron`, `timezone`, `run_kind`, `run_input` jsonb, `enabled`, `last_run_at`, `next_run_at` |
| `webhooks` | `id`, `tenant_id`, `event`, `url`, `secret`, `enabled`, `created_at` |
| `webhook_deliveries` | `id`, `tenant_id`, `webhook_id`, `run_id`, `status`(pending/delivered/failed), `attempt`, `next_attempt_at`, `response_status`, `created_at` |

## Build order (TDD each step; watch red before green)

1. **Schema + migration.** Add the 6 tables to `packages/db/src/schema.ts`; `db:generate` the
   `0003_*.sql` migration; extend `rls.test.ts` to assert RLS + policy on each new table.
2. **RunStore** (`packages/registry`). `enqueue`, `claimNext` (SKIP LOCKED), `markRunning`,
   `finish` (succeeded/failed with error+cost), `get`, `list`. Test: two concurrent `claimNext`
   never return the same run (real Postgres).
3. **DatasetStore.** `create`, `append` (monotonic `seq`, bumps `item_count`), `get`,
   `items` (paginated). Test: append roundtrip + pagination.
4. **Executor.** Claim → dispatch by `kind` to an injected run handler → append results to a fresh
   dataset → `finish`. Retry ≤2 on throw. Test: enqueue→tick→dataset lands; failure retries then
   goes terminal. Handler is injected so the executor test needs no crawl engine.
5. **Cron next-run** (pure). `nextRun(cron, tz, after)` via `cron-parser`. Test: a non-UTC tz across
   a spring-forward DST boundary.
6. **ScheduleStore + scheduler tick.** `create`, `due` (enabled, `next_run_at <= now`), `advance`
   (compute next, set `last_run_at`/`next_run_at`). Tick creates a run per due schedule and advances
   it. Test: a due schedule yields exactly one run and re-arms.
7. **Webhook signing + backoff** (pure). `sign(body, secret)` = HMAC-SHA256 hex; `backoffAt(attempt,
   now)` over the fixed schedule. Tests: known-vector signature; the five offsets.
8. **WebhookStore + delivery worker.** `create`, `forEvent`, `enqueue`, `claimDue`, `markDelivered`,
   `markRetry`, `markFailed`. Worker POSTs (injected fetch + clock), advances on the backoff
   schedule. Executor enqueues `run.succeeded` / `run.failed` on finish. Tests: worker delivers,
   signs, and backs off; terminal after five.
9. **MCP tools** (`packages/mcp-server`), gated on `DATABASE_URL`: `hypercrawl_run` (enqueue),
   `hypercrawl_run_get`, `hypercrawl_dataset_get`, `hypercrawl_schedule_create`/`_list`,
   `hypercrawl_webhook_create`/`_list`. Start the executor + scheduler + delivery loops in `serve`.
   Tests: handlers against injected stores.
10. **Milestone 0 deploy.** `vm-startup.sh` provisions local Postgres (role + db), runs migrations +
    `db:rls-bootstrap` + seeds the `local` tenant, and sets `DATABASE_URL`/`APP_DATABASE_URL` in the
    unit. Honors an operator-supplied `DATABASE_URL` (Neon/Cloud SQL) via metadata instead. Runbook
    in `deploy/gcp/README.md`. Idempotent.
11. **README.** Flip the roadmap row; add a Run-primitives section (tables, tools, env, deploy DB
    step).

## Testing

Mirrors the repo split: pure logic unit-tested with fakes (cron, signing, backoff, executor with an
injected handler); Postgres-touching stores tested against testcontainers, guarded by
`hasContainerRuntime()` so they skip cleanly where Docker is absent. The claim-queue concurrency test
runs against real Postgres alongside the existing `rls.test.ts`.

## Deployment note

The `vm-startup.sh` change is idempotent script code landed behind a PR. Provisioning the running
`hypercrawl-vm` is a deliberate operator deploy step (it touches shared prod infra), documented in
the runbook — not run automatically from this branch.
