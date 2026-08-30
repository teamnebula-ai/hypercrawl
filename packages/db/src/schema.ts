/**
 * HyperCrawl Multi-Tenant Schema
 *
 * Seven tables forming the SaaS data foundation. Row-Level Security (RLS) is
 * enabled on every table; per-tenant isolation is enforced by policies that
 * compare `tenant_id` against `hypercrawl.current_tenant_id()` — a SQL helper installed
 * by the RLS bootstrap that reads the `app.current_tenant_id` GUC set inside
 * withTenantContext().
 *
 * Mirrors HyperScale's proven recipe (organizations/api_keys → tenants/
 * api_keys), renamed for HyperCrawl.
 *
 * Column DB names are snake_case (tenant_id, url_pattern, ...) so the RLS
 * predicate `tenant_id = hypercrawl.current_tenant_id()` references real columns.
 */

import {
  pgSchema,
  text,
  timestamp,
  jsonb,
  uuid,
  boolean,
  integer,
  doublePrecision,
  index,
  unique,
  pgPolicy,
  customType,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { hypercrawlApp } from "./_roles";

// =============================================================================
// SCHEMA
// =============================================================================

/**
 * All HyperCrawl tables live in a dedicated `hypercrawl` Postgres schema
 * rather than `public`.
 *
 * This exists so HyperCrawl can be embedded INSIDE a host application's
 * database (EngageMate is the first such consumer) instead of requiring a
 * database of its own. In `public` the table names collide with ordinary
 * application names — `users`, `sessions`, `api_keys`, `tenants` — and the
 * generated DDL is `CREATE TABLE IF NOT EXISTS`, so a collision would not
 * error. It would silently bind HyperCrawl to the host's table and then
 * read and write it. A dedicated schema makes that impossible.
 */
export const hypercrawlSchema = pgSchema("hypercrawl");

// =============================================================================
// CUSTOM TYPES
// =============================================================================

/** Postgres `bytea` — drizzle-orm has no native bytea helper. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

// =============================================================================
// TENANTS
// =============================================================================

/**
 * Tenants table. The root of multi-tenancy. `id` IS the tenant id, so the
 * RLS policy matches on `id` directly.
 */
export const tenants = hypercrawlSchema
  .table(
    "tenants",
    {
      id: text("id").primaryKey(),
      name: text("name").notNull(),
      slug: text("slug").notNull().unique(),
      settings: jsonb("settings").default({}).notNull(),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
      updatedAt: timestamp("updated_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
      deletedAt: timestamp("deleted_at", { withTimezone: true }),
    },
    (table) => [
      index("idx_tenants_slug").on(table.slug),
      pgPolicy("hc_tenants", {
        as: "permissive",
        for: "all",
        to: hypercrawlApp,
        using: sql`id = hypercrawl.current_tenant_id()`,
        withCheck: sql`id = hypercrawl.current_tenant_id()`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================
// USERS
// =============================================================================

/**
 * Users table. Global — readable by all app-role queries (needed for FK
 * joins), never tenant-scoped on read.
 */
export const users = hypercrawlSchema
  .table(
    "users",
    {
      id: text("id").primaryKey(),
      email: text("email").notNull().unique(),
      name: text("name"),
      imageUrl: text("image_url"),
      /** The user's currently-active tenant. Plain text (not a FK). NULL on
       *  first sign-in until a resolver writes it. */
      activeTenantId: text("active_tenant_id"),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
      updatedAt: timestamp("updated_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    () => [
      pgPolicy("hc_users_read", {
        as: "permissive",
        for: "select",
        to: hypercrawlApp,
        using: sql`true`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================
// API KEYS
// =============================================================================

export const apiKeys = hypercrawlSchema
  .table(
    "api_keys",
    {
      id: uuid("id").primaryKey().defaultRandom(),
      keyHash: text("key_hash").notNull().unique(), // sha256 of the raw key
      tenantId: text("tenant_id")
        .notNull()
        .references(() => tenants.id, { onDelete: "cascade" }),
      userId: text("user_id")
        .notNull()
        .references(() => users.id, { onDelete: "cascade" }),
      name: text("name").notNull(),
      isActive: boolean("is_active").notNull().default(true),
      permissions: jsonb("permissions").$type<string[]>().default([]),
      lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
      expiresAt: timestamp("expires_at", { withTimezone: true }),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    () => [
      pgPolicy("hc_api_keys", {
        as: "permissive",
        for: "all",
        to: hypercrawlApp,
        using: sql`tenant_id = hypercrawl.current_tenant_id()`,
        withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================
// REGISTRY ENTRIES
// =============================================================================

/**
 * Registry entries — the per-tenant learned extraction/crawl registry.
 * Replaces the sqlite registry (later task).
 */
export const registryEntries = hypercrawlSchema
  .table(
    "registry_entries",
    {
      id: uuid("id").primaryKey().defaultRandom(),
      tenantId: text("tenant_id")
        .notNull()
        .references(() => tenants.id, { onDelete: "cascade" }),
      domain: text("domain").notNull(),
      urlPattern: text("url_pattern").notNull(),
      data: jsonb("data").notNull(),
      hitCount: integer("hit_count").notNull().default(0),
      version: integer("version").notNull().default(1),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
      updatedAt: timestamp("updated_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      unique("uq_registry_entries_tenant_domain_pattern").on(
        table.tenantId,
        table.domain,
        table.urlPattern,
      ),
      index("idx_registry_entries_tenant_domain").on(
        table.tenantId,
        table.domain,
      ),
      index("idx_registry_entries_tenant_hits").on(
        table.tenantId,
        table.hitCount.desc(),
      ),
      pgPolicy("hc_registry_entries", {
        as: "permissive",
        for: "all",
        to: hypercrawlApp,
        using: sql`tenant_id = hypercrawl.current_tenant_id()`,
        withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================
// REQUEST LOG
// =============================================================================

export const requestLog = hypercrawlSchema
  .table(
    "request_log",
    {
      id: uuid("id").primaryKey().defaultRandom(),
      tenantId: text("tenant_id")
        .notNull()
        .references(() => tenants.id, { onDelete: "cascade" }),
      ts: timestamp("ts", { withTimezone: true }).notNull().defaultNow(),
      domain: text("domain").notNull(),
      status: text("status").notNull(),
    },
    (table) => [
      index("idx_request_log_tenant_ts").on(table.tenantId, table.ts),
      pgPolicy("hc_request_log", {
        as: "permissive",
        for: "all",
        to: hypercrawlApp,
        using: sql`tenant_id = hypercrawl.current_tenant_id()`,
        withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================
// SESSIONS
// =============================================================================

/**
 * Sessions — encrypted authenticated browser storage state, one per
 * (tenant, domain). `storage_state_encrypted` is ciphertext (bytea); the
 * encryption key lives outside the DB (SESSION_ENC_KEY).
 */
export const sessions = hypercrawlSchema
  .table(
    "sessions",
    {
      id: uuid("id").primaryKey().defaultRandom(),
      tenantId: text("tenant_id")
        .notNull()
        .references(() => tenants.id, { onDelete: "cascade" }),
      domain: text("domain").notNull(),
      storageStateEncrypted: bytea("storage_state_encrypted").notNull(),
      createdBy: text("created_by"),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
      updatedAt: timestamp("updated_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      unique("uq_sessions_tenant_domain").on(table.tenantId, table.domain),
      pgPolicy("hc_sessions", {
        as: "permissive",
        for: "all",
        to: hypercrawlApp,
        using: sql`tenant_id = hypercrawl.current_tenant_id()`,
        withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================
// CAPABILITY MEMORY
// =============================================================================

/**
 * Capability memory — per-(tenant, domain, page-type, rung) outcome stats that
 * let the acquire() router start each site on the CHEAPEST rung that recently
 * works instead of always climbing from rung 0. One row per rung tier; the
 * router reads all tiers for a (domain, pageType) and picks the cheapest whose
 * recent success-rate clears the threshold (see @hypercrawl/registry capability
 * logic). Net-new table (finding F3): the registry stored only extraction
 * templates, so capability memory has its own home — with tenant_id from day one
 * so one tenant's routing never leaks into another's.
 */
export const capabilityMemory = hypercrawlSchema
  .table(
    "capability_memory",
    {
      id: uuid("id").primaryKey().defaultRandom(),
      tenantId: text("tenant_id")
        .notNull()
        .references(() => tenants.id, { onDelete: "cascade" }),
      domain: text("domain").notNull(),
      /** Page class within a domain (e.g. "product", "list"); "" means "any". */
      pageType: text("page_type").notNull(),
      /** The ladder rung this row scores (0-6). */
      tier: integer("tier").notNull(),
      successCount: integer("success_count").notNull().default(0),
      attemptCount: integer("attempt_count").notNull().default(0),
      /** Sum of costUsd across attempts; avg = total / attemptCount. */
      totalCostUsd: doublePrecision("total_cost_usd").notNull().default(0),
      /** When any outcome (success/failure) was last recorded — drives decay. */
      lastOutcomeAt: timestamp("last_outcome_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
      /** When this rung last SUCCEEDED, or null if never. */
      lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
      updatedAt: timestamp("updated_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      unique("uq_capability_memory_tenant_domain_pagetype_tier").on(
        table.tenantId,
        table.domain,
        table.pageType,
        table.tier,
      ),
      index("idx_capability_memory_tenant_domain_pagetype").on(
        table.tenantId,
        table.domain,
        table.pageType,
      ),
      pgPolicy("hc_capability_memory", {
        as: "permissive",
        for: "all",
        to: hypercrawlApp,
        using: sql`tenant_id = hypercrawl.current_tenant_id()`,
        withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================
// CRAWL SNAPSHOTS
// =============================================================================

/**
 * Crawl snapshots — stateful change tracking for hypercrawl_crawl_site. One row
 * = the LATEST {url: hash} baseline for one tracked stream (tenant + stream_key).
 * The diff itself runs in code (@hypercrawl/core classifyChange/removedUrls);
 * this table is storage only. `intent` rides on the row (not the key): a stream
 * never mixes markdown and data hashes — an intent mismatch on load is treated
 * as no-baseline and the save overwrites (see the 2026-07-06 design spec).
 */
export const crawlSnapshots = hypercrawlSchema
  .table(
    "crawl_snapshots",
    {
      id: uuid("id").primaryKey().defaultRandom(),
      tenantId: text("tenant_id")
        .notNull()
        .references(() => tenants.id, { onDelete: "cascade" }),
      /** Caller's `trackAs`, or the default `${origin}${pathname}#${intent}` key. */
      streamKey: text("stream_key").notNull(),
      intent: text("intent").notNull(),
      /** Observability: the seed URL of the crawl that produced this baseline. */
      seedUrl: text("seed_url").notNull(),
      hashes: jsonb("hashes").$type<Record<string, string>>().notNull(),
      /** Object.keys(hashes).length — listings without loading the map. */
      pageCount: integer("page_count").notNull().default(0),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
      updatedAt: timestamp("updated_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      unique("uq_crawl_snapshots_tenant_stream").on(
        table.tenantId,
        table.streamKey,
      ),
      pgPolicy("hc_crawl_snapshots", {
        as: "permissive",
        for: "all",
        to: hypercrawlApp,
        using: sql`tenant_id = hypercrawl.current_tenant_id()`,
        withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================
// PLATFORM ACCOUNTS  (native account pool — spec milestone 5)
// =============================================================================

/**
 * Pool of authenticated per-platform accounts for native extraction from the
 * ban-heavy platforms (Instagram, LinkedIn, Facebook, X). Deliberately NOT a
 * widening of `sessions`: that table is unique on (tenant, domain) and holds
 * exactly one state per domain, while a pool is many-per-platform with
 * independent health. `storage_state_encrypted` uses the SAME AES-256-GCM +
 * SESSION_ENC_KEY scheme as sessions (see registry/src/accounts.ts), so its
 * ciphertext is likewise revoked from the app role by the RLS bootstrap.
 * `health` is an enum-by-convention: healthy | cooling | banned | unverified.
 */
export const platformAccounts = hypercrawlSchema
  .table(
    "platform_accounts",
    {
      id: uuid("id").primaryKey().defaultRandom(),
      tenantId: text("tenant_id")
        .notNull()
        .references(() => tenants.id, { onDelete: "cascade" }),
      platform: text("platform").notNull(),
      label: text("label").notNull(),
      storageStateEncrypted: bytea("storage_state_encrypted").notNull(),
      // Sticky residential exit this account is pinned to (stable for its lifetime).
      proxyUrl: text("proxy_url"),
      // healthy | cooling | banned | unverified — an account is unverified until
      // its first successful use flips it to healthy.
      health: text("health").notNull().default("unverified"),
      banCount: integer("ban_count").notNull().default(0),
      lastOkAt: timestamp("last_ok_at", { withTimezone: true }),
      cooldownUntil: timestamp("cooldown_until", { withTimezone: true }),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
      updatedAt: timestamp("updated_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      unique("uq_platform_accounts_tenant_platform_label").on(
        table.tenantId,
        table.platform,
        table.label,
      ),
      // Supports the pool's per-platform selection scan.
      index("idx_platform_accounts_selection").on(
        table.tenantId,
        table.platform,
        table.health,
      ),
      pgPolicy("hc_platform_accounts", {
        as: "permissive",
        for: "all",
        to: hypercrawlApp,
        using: sql`tenant_id = hypercrawl.current_tenant_id()`,
        withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================
// RUNS
// =============================================================================

/**
 * Runs — the async job lifecycle. A run is enqueued (`queued`), claimed by the
 * executor via a `FOR UPDATE SKIP LOCKED` scan (`running`), and finishes
 * `succeeded` / `failed` / `aborted`. `dataset_id` points at the dataset the run
 * produced (a plain pointer, not an FK, to avoid a runs<->datasets cycle;
 * datasets.run_id is the enforced side). Retried at most twice (`attempt`); a
 * third failure is terminal.
 */
export const runs = hypercrawlSchema
  .table(
    "runs",
    {
      id: uuid("id").primaryKey().defaultRandom(),
      tenantId: text("tenant_id")
        .notNull()
        .references(() => tenants.id, { onDelete: "cascade" }),
      /** What to run: "crawl" | "crawl_site" | "acquire" | "platform" | ... */
      kind: text("kind").notNull(),
      input: jsonb("input").notNull().default({}),
      /** queued | running | succeeded | failed | aborted */
      status: text("status").notNull().default("queued"),
      /** The dataset this run produced; null until the executor creates it. */
      datasetId: uuid("dataset_id"),
      costUsd: doublePrecision("cost_usd").notNull().default(0),
      /** Completed attempts. 0 while queued; a run is terminal after attempt 3. */
      attempt: integer("attempt").notNull().default(0),
      startedAt: timestamp("started_at", { withTimezone: true }),
      claimToken: uuid("claim_token"),
      claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
      finishedAt: timestamp("finished_at", { withTimezone: true }),
      error: text("error"),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      // The claim scan is `WHERE status='queued' ORDER BY created_at` across all
      // tenants (service role), so this index is intentionally NOT tenant-first.
      index("idx_runs_status_created").on(table.status, table.createdAt),
      index("idx_runs_expired_claims")
        .on(table.claimExpiresAt, table.createdAt)
        .where(sql`status = 'running'`),
      index("idx_runs_tenant_created").on(
        table.tenantId,
        table.createdAt.desc(),
      ),
      pgPolicy("hc_runs", {
        as: "permissive",
        for: "all",
        to: hypercrawlApp,
        using: sql`tenant_id = hypercrawl.current_tenant_id()`,
        withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================
// DATASETS
// =============================================================================

/**
 * Datasets — the result container. One per run (`run_id`), holding an ordered
 * sequence of `dataset_items`. Retry publication can replace the sequence in
 * one transaction. `item_count` lets listings avoid an aggregate.
 */
export const datasets = hypercrawlSchema
  .table(
    "datasets",
    {
      id: uuid("id").primaryKey().defaultRandom(),
      tenantId: text("tenant_id")
        .notNull()
        .references(() => tenants.id, { onDelete: "cascade" }),
      name: text("name").notNull(),
      runId: uuid("run_id")
        .notNull()
        .references(() => runs.id, { onDelete: "cascade" }),
      itemCount: integer("item_count").notNull().default(0),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      index("idx_datasets_tenant_created").on(
        table.tenantId,
        table.createdAt.desc(),
      ),
      unique("uq_datasets_run").on(table.runId),
      pgPolicy("hc_datasets", {
        as: "permissive",
        for: "all",
        to: hypercrawlApp,
        using: sql`tenant_id = hypercrawl.current_tenant_id()`,
        withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================
// DATASET ITEMS
// =============================================================================

/**
 * Dataset items — ordered results within a dataset. `seq` is a per-dataset
 * index (1..N), unique within the dataset, so pagination uses `ORDER BY seq`.
 * Retry publication replaces the full set inside one transaction.
 */
export const datasetItems = hypercrawlSchema
  .table(
    "dataset_items",
    {
      id: uuid("id").primaryKey().defaultRandom(),
      tenantId: text("tenant_id")
        .notNull()
        .references(() => tenants.id, { onDelete: "cascade" }),
      datasetId: uuid("dataset_id")
        .notNull()
        .references(() => datasets.id, { onDelete: "cascade" }),
      seq: integer("seq").notNull(),
      data: jsonb("data").notNull(),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      unique("uq_dataset_items_dataset_seq").on(table.datasetId, table.seq),
      index("idx_dataset_items_dataset_seq").on(table.datasetId, table.seq),
      pgPolicy("hc_dataset_items", {
        as: "permissive",
        for: "all",
        to: hypercrawlApp,
        using: sql`tenant_id = hypercrawl.current_tenant_id()`,
        withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================
// SCHEDULES
// =============================================================================

/**
 * Schedules — cron → run. A tick claims schedules where `next_run_at <= now()`,
 * creates a `runs` row of `run_kind` / `run_input`, and advances `next_run_at`
 * from the cron expression in the stored `timezone`.
 */
export const schedules = hypercrawlSchema
  .table(
    "schedules",
    {
      id: uuid("id").primaryKey().defaultRandom(),
      tenantId: text("tenant_id")
        .notNull()
        .references(() => tenants.id, { onDelete: "cascade" }),
      cron: text("cron").notNull(),
      timezone: text("timezone").notNull().default("UTC"),
      runKind: text("run_kind").notNull(),
      runInput: jsonb("run_input").notNull().default({}),
      enabled: boolean("enabled").notNull().default(true),
      lastRunAt: timestamp("last_run_at", { withTimezone: true }),
      nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull(),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      // Tick scans enabled schedules due now, across tenants (service role).
      index("idx_schedules_enabled_next").on(table.enabled, table.nextRunAt),
      index("idx_schedules_tenant_created").on(
        table.tenantId,
        table.createdAt.desc(),
      ),
      pgPolicy("hc_schedules", {
        as: "permissive",
        for: "all",
        to: hypercrawlApp,
        using: sql`tenant_id = hypercrawl.current_tenant_id()`,
        withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================
// WEBHOOKS
// =============================================================================

/**
 * Webhooks — subscriptions to run-lifecycle events. On a matching event the
 * delivery worker enqueues a `webhook_deliveries` row and POSTs the payload
 * signed with `secret` (HMAC-SHA256).
 */
export const webhooks = hypercrawlSchema
  .table(
    "webhooks",
    {
      id: uuid("id").primaryKey().defaultRandom(),
      tenantId: text("tenant_id")
        .notNull()
        .references(() => tenants.id, { onDelete: "cascade" }),
      /** run.succeeded | run.failed | ... */
      event: text("event").notNull(),
      url: text("url").notNull(),
      secret: text("secret").notNull(),
      enabled: boolean("enabled").notNull().default(true),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      index("idx_webhooks_tenant_event").on(table.tenantId, table.event),
      index("idx_webhooks_tenant_created").on(
        table.tenantId,
        table.createdAt.desc(),
      ),
      pgPolicy("hc_webhooks", {
        as: "permissive",
        for: "all",
        to: hypercrawlApp,
        using: sql`tenant_id = hypercrawl.current_tenant_id()`,
        withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================
// WEBHOOK DELIVERIES
// =============================================================================

/**
 * Webhook deliveries — one row per delivery attempt lifecycle. Recorded rather
 * than fire-and-forget so a missed alert is diagnosable. The worker claims
 * `pending` rows due (`next_attempt_at <= now()`), POSTs, and on failure backs
 * off (1m, 5m, 25m, 2h, 10h — five attempts) before `failed`.
 */
export const webhookDeliveries = hypercrawlSchema
  .table(
    "webhook_deliveries",
    {
      id: uuid("id").primaryKey().defaultRandom(),
      tenantId: text("tenant_id")
        .notNull()
        .references(() => tenants.id, { onDelete: "cascade" }),
      webhookId: uuid("webhook_id")
        .notNull()
        .references(() => webhooks.id, { onDelete: "cascade" }),
      runId: uuid("run_id").references(() => runs.id, { onDelete: "cascade" }),
      /** pending | processing | delivered | failed */
      status: text("status").notNull().default("pending"),
      attempt: integer("attempt").notNull().default(0),
      nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
      claimToken: uuid("claim_token"),
      claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
      responseStatus: integer("response_status"),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      unique("uq_webhook_deliveries_webhook_run").on(
        table.webhookId,
        table.runId,
      ),
      // Worker scans pending deliveries due now, across tenants (service role).
      index("idx_webhook_deliveries_status_next").on(
        table.status,
        table.nextAttemptAt,
      ),
      index("idx_webhook_deliveries_expired_claims")
        .on(table.claimExpiresAt)
        .where(sql`status = 'processing'`),
      pgPolicy("hc_webhook_deliveries", {
        as: "permissive",
        for: "all",
        to: hypercrawlApp,
        using: sql`tenant_id = hypercrawl.current_tenant_id()`,
        withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
      }),
    ],
  )
  .enableRLS();

// =============================================================================

// TYPE EXPORTS
// =============================================================================

export type TenantRow = typeof tenants.$inferSelect;
export type NewTenantRow = typeof tenants.$inferInsert;
export type UserRow = typeof users.$inferSelect;
export type NewUserRow = typeof users.$inferInsert;
export type ApiKeyRow = typeof apiKeys.$inferSelect;
export type NewApiKeyRow = typeof apiKeys.$inferInsert;
export type RegistryEntryRow = typeof registryEntries.$inferSelect;
export type NewRegistryEntryRow = typeof registryEntries.$inferInsert;
export type RequestLogRow = typeof requestLog.$inferSelect;
export type NewRequestLogRow = typeof requestLog.$inferInsert;
export type SessionRow = typeof sessions.$inferSelect;
export type NewSessionRow = typeof sessions.$inferInsert;
export type CapabilityMemoryRow = typeof capabilityMemory.$inferSelect;
export type NewCapabilityMemoryRow = typeof capabilityMemory.$inferInsert;
export type CrawlSnapshotRow = typeof crawlSnapshots.$inferSelect;
export type NewCrawlSnapshotRow = typeof crawlSnapshots.$inferInsert;
export type PlatformAccountRow = typeof platformAccounts.$inferSelect;
export type NewPlatformAccountRow = typeof platformAccounts.$inferInsert;
export type RunRow = typeof runs.$inferSelect;
export type NewRunRow = typeof runs.$inferInsert;
export type DatasetRow = typeof datasets.$inferSelect;
export type NewDatasetRow = typeof datasets.$inferInsert;
export type DatasetItemRow = typeof datasetItems.$inferSelect;
export type NewDatasetItemRow = typeof datasetItems.$inferInsert;
export type ScheduleRow = typeof schedules.$inferSelect;
export type NewScheduleRow = typeof schedules.$inferInsert;
export type WebhookRow = typeof webhooks.$inferSelect;
export type NewWebhookRow = typeof webhooks.$inferInsert;
export type WebhookDeliveryRow = typeof webhookDeliveries.$inferSelect;
export type NewWebhookDeliveryRow = typeof webhookDeliveries.$inferInsert;
