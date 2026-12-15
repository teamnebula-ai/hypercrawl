/**
 * HyperCrawl Multi-Tenant Schema
 *
 * Tenant-owned tables form the SaaS data foundation. Row-Level Security (RLS) is
 * enabled on every table; per-tenant isolation is enforced by policies that
 * compare `tenant_id` against `hypercrawl.current_tenant_id()` — a SQL helper installed
 * by migrations that reads the `app.current_tenant_id` GUC set inside
 * withTenantContext().
 *
 * Mirrors HyperScale's proven recipe (organizations/api_keys → tenants/
 * api_keys), renamed for HyperCrawl.
 *
 * Column DB names are snake_case (tenant_id, url_pattern, ...) so the RLS
 * predicate `tenant_id = hypercrawl.current_tenant_id()` references real columns.
 */

import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { pgCore, sql } from "./orm";
import { hypercrawlApp } from "./_roles";

const {
  pgSchema,
  text,
  timestamp,
  jsonb,
  uuid,
  boolean,
  integer,
  bigint,
  doublePrecision,
  index,
  unique,
  pgPolicy,
  customType,
  foreignKey,
  check,
  primaryKey,
  date,
} = pgCore;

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
export const tenants = hypercrawlSchema.table(
  "tenants",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    settings: jsonb("settings").default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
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
  ]
).enableRLS();

// =============================================================================
// USERS
// =============================================================================

/**
 * Users table. Global — readable by all app-role queries (needed for FK
 * joins), never tenant-scoped on read.
 */
export const users = hypercrawlSchema.table(
  "users",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull().unique(),
    name: text("name"),
    imageUrl: text("image_url"),
    /** The user's currently-active tenant. Plain text (not a FK). NULL on
     *  first sign-in until a resolver writes it. */
    activeTenantId: text("active_tenant_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  () => [
    // A tenant sees only its own users: the active-tenant mapping, or a user
    // holding a key in the tenant. Foreign-key checks do not need this policy.
    pgPolicy("hc_users_read", {
      as: "permissive",
      for: "select",
      to: hypercrawlApp,
      using: sql`active_tenant_id = hypercrawl.current_tenant_id() OR EXISTS (SELECT 1 FROM hypercrawl.api_keys k WHERE k.user_id = users.id AND k.tenant_id = hypercrawl.current_tenant_id())`,
    }),
  ]
).enableRLS();

// =============================================================================
// API KEYS
// =============================================================================

/** Coarse authorization scopes carried by API keys and OAuth grants. */
export const API_KEY_SCOPES = ["read", "run", "admin"] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export const apiKeys = hypercrawlSchema.table(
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
    /** Coarse scopes (read, run, admin). Keys that predate scopes migrated to all three. */
    scopes: text("scopes").array().$type<ApiKeyScope[]>().notNull().default(sql`'{read,run,admin}'::text[]`),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  () => [
    check("api_keys_scopes_check", sql`scopes <@ ARRAY['read','run','admin']::text[]`),
    pgPolicy("hc_api_keys", {
      as: "permissive",
      for: "all",
      to: hypercrawlApp,
      using: sql`tenant_id = hypercrawl.current_tenant_id()`,
      withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
    }),
  ]
).enableRLS();

// =============================================================================
// REGISTRY ENTRIES
// =============================================================================

/**
 * Registry entries — the per-tenant learned extraction/crawl registry.
 * Replaces the sqlite registry (later task).
 */
export const registryEntries = hypercrawlSchema.table(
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
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("uq_registry_entries_tenant_domain_pattern").on(
      table.tenantId,
      table.domain,
      table.urlPattern
    ),
    index("idx_registry_entries_tenant_domain").on(table.tenantId, table.domain),
    index("idx_registry_entries_tenant_hits").on(table.tenantId, table.hitCount.desc()),
    pgPolicy("hc_registry_entries", {
      as: "permissive",
      for: "all",
      to: hypercrawlApp,
      using: sql`tenant_id = hypercrawl.current_tenant_id()`,
      withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
    }),
  ]
).enableRLS();

// =============================================================================
// REQUEST LOG
// =============================================================================

export const requestLog = hypercrawlSchema.table(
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
  ]
).enableRLS();

// =============================================================================
// SESSIONS
// =============================================================================

/**
 * Sessions — encrypted authenticated browser storage state, one per
 * (tenant, domain). `storage_state_encrypted` is ciphertext (bytea); the
 * encryption key lives outside the DB (SESSION_ENC_KEY).
 */
export const sessions = hypercrawlSchema.table(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    domain: text("domain").notNull(),
    /** The site's own user id for the saved login ("" for sites without an
     *  account rule), so several accounts' logins for one domain sit side by side. */
    account: text("account").notNull().default(""),
    storageStateEncrypted: bytea("storage_state_encrypted").notNull(),
    /** Set when a crawl with this login landed on the login page. The row is kept;
     *  lookups just try it last. A fresh save clears it. */
    failedAt: timestamp("failed_at", { withTimezone: true }),
    /** Set when this login was also seeded into a persistent server browser
     *  profile (mcp-server site-profiles.ts); null for a cookie-only login. */
    profileSeededAt: timestamp("profile_seeded_at", { withTimezone: true }),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("uq_sessions_tenant_domain_account").on(table.tenantId, table.domain, table.account),
    pgPolicy("hc_sessions", {
      as: "permissive",
      for: "all",
      to: hypercrawlApp,
      using: sql`tenant_id = hypercrawl.current_tenant_id()`,
      withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
    }),
  ]
).enableRLS();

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
export const capabilityMemory = hypercrawlSchema.table(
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
    lastOutcomeAt: timestamp("last_outcome_at", { withTimezone: true }).notNull().defaultNow(),
    /** When this rung last SUCCEEDED, or null if never. */
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    /** Learned artifact this rung runs for the path template (replay request / extractor). */
    artifact: jsonb("artifact"),
    /** When the artifact was last re-verified against a live page, and the verdict. */
    lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
    lastVerifyOk: boolean("last_verify_ok"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("uq_capability_memory_tenant_domain_pagetype_tier").on(
      table.tenantId,
      table.domain,
      table.pageType,
      table.tier
    ),
    index("idx_capability_memory_tenant_domain_pagetype").on(
      table.tenantId,
      table.domain,
      table.pageType
    ),
    pgPolicy("hc_capability_memory", {
      as: "permissive",
      for: "all",
      to: hypercrawlApp,
      using: sql`tenant_id = hypercrawl.current_tenant_id()`,
      withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
    }),
  ]
).enableRLS();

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
export const crawlSnapshots = hypercrawlSchema.table(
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
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("uq_crawl_snapshots_tenant_stream").on(table.tenantId, table.streamKey),
    pgPolicy("hc_crawl_snapshots", {
      as: "permissive",
      for: "all",
      to: hypercrawlApp,
      using: sql`tenant_id = hypercrawl.current_tenant_id()`,
      withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
    }),
  ]
).enableRLS();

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
export const platformAccounts = hypercrawlSchema.table(
  "platform_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    platform: text("platform").notNull(),
    label: text("label").notNull(),
    storageStateEncrypted: bytea("storage_state_encrypted").notNull(),
    // LEGACY plaintext exit. The exit URL carries the proxy's username and
    // password, so it now lives in proxy_url_encrypted; only the backfill
    // (registry/src/account-proxy-secret.ts) reads this, and it nulls each row
    // it moves. Dropped by a follow-up migration once every env is backfilled.
    proxyUrl: text("proxy_url"),
    // Sticky residential exit this account is pinned to (stable for its
    // lifetime), AES-256-GCM like storage_state_encrypted, bound to tenant + id.
    proxyUrlEncrypted: bytea("proxy_url_encrypted"),
    // healthy | cooling | banned | unverified — an account is unverified until
    // its first successful use flips it to healthy.
    health: text("health").notNull().default("unverified"),
    banCount: integer("ban_count").notNull().default(0),
    lastOkAt: timestamp("last_ok_at", { withTimezone: true }),
    cooldownUntil: timestamp("cooldown_until", { withTimezone: true }),
    // Set only for an account enrolled through /v1/instagram/accounts: the
    // caller's org (a HyperScale organization id). That account acts for that
    // org alone, so the shared pool never selects it for other reads.
    externalOrgId: text("external_org_id"),
    // The platform's own id and handle for the logged-in user, once verified.
    platformUserId: text("platform_user_id"),
    platformUsername: text("platform_username"),
    // The country / region / city its sticky exit was filled with at enrollment,
    // so callers can show where the account appears from. Null for a fixed exit.
    proxyGeo: jsonb("proxy_geo").$type<Record<string, string>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("uq_platform_accounts_tenant_platform_label").on(
      table.tenantId,
      table.platform,
      table.label,
    ),
    // Supports the pool's per-platform selection scan.
    index("idx_platform_accounts_selection").on(table.tenantId, table.platform, table.health),
    pgPolicy("hc_platform_accounts", {
      as: "permissive",
      for: "all",
      to: hypercrawlApp,
      using: sql`tenant_id = hypercrawl.current_tenant_id()`,
      withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
    }),
  ]
).enableRLS();

/**
 * One row per Idempotency-Key for an Instagram action taken as an org-dedicated
 * account (design: hyperscale#497, section 4.2). A repeat key returns `response`
 * without touching Instagram; `request_hash` makes a repeat key with a
 * different body detectable. `status` starts `pending` and becomes the final
 * outcome (confirmed, skipped, uncertain, failed) once the action returns.
 */
export const instagramActionReceipts = hypercrawlSchema.table(
  "instagram_action_receipts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
    accountId: uuid("account_id").notNull().references(() => platformAccounts.id, { onDelete: "cascade" }),
    idempotencyKey: text("idempotency_key").notNull(),
    requestHash: text("request_hash").notNull(),
    action: text("action").notNull(),
    target: text("target").notNull(),
    status: text("status").notNull().default("pending"),
    code: text("code"),
    response: jsonb("response"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("uq_instagram_action_receipts_tenant_key").on(table.tenantId, table.idempotencyKey),
    // Supports the per-account daily backstop count.
    index("idx_instagram_action_receipts_account_day").on(table.tenantId, table.accountId, table.createdAt),
    pgPolicy("hc_instagram_action_receipts", {
      as: "permissive",
      for: "all",
      to: hypercrawlApp,
      using: sql`tenant_id = hypercrawl.current_tenant_id()`,
      withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
    }),
  ]
).enableRLS();

/**
 * One row per platform account: who holds it right now (an expiring lease, so a
 * crashed holder is reclaimed once `lease_expires_at` passes), when it was last
 * handed out (least-recently-used fairness), its rate-budget windows, its
 * consecutive block strikes (exponential cooldown) and whether it needs a new
 * login. Acquired with SELECT ... FOR UPDATE SKIP LOCKED on THIS row, so two
 * workers never hold one account at once (registry/src/account-leases.ts).
 */
export const accountLeases = hypercrawlSchema.table(
  "account_leases",
  {
    accountId: uuid("account_id").primaryKey().references(() => platformAccounts.id, { onDelete: "cascade" }),
    tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
    leaseId: uuid("lease_id"),
    holder: text("holder"),
    purpose: text("purpose"),
    leasedAt: timestamp("leased_at", { withTimezone: true }),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    lastLeasedAt: timestamp("last_leased_at", { withTimezone: true }),
    hourWindowStart: timestamp("hour_window_start", { withTimezone: true }),
    hourCount: integer("hour_count").notNull().default(0),
    dayWindowStart: timestamp("day_window_start", { withTimezone: true }),
    dayCount: integer("day_count").notNull().default(0),
    strikes: integer("strikes").notNull().default(0),
    lastBlockReason: text("last_block_reason"),
    reauthRequired: boolean("reauth_required").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_account_leases_tenant").on(table.tenantId, table.leaseExpiresAt),
    pgPolicy("hc_account_leases", {
      as: "permissive",
      for: "all",
      to: hypercrawlApp,
      using: sql`tenant_id = hypercrawl.current_tenant_id()`,
      withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
    }),
  ]
).enableRLS();

// =============================================================================
// TYPE EXPORTS
// =============================================================================

// =============================================================================
// ASYNCHRONOUS RUNS
// =============================================================================

/** Queue records carry an expiring claim token so later workers can fence stale owners. */
export const runs = hypercrawlSchema.table("runs", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  input: jsonb("input").notNull().default({}),
  status: text("status").notNull().default("queued"),
  datasetId: uuid("dataset_id"),
  costUsd: doublePrecision("cost_usd").notNull().default(0),
  attempt: integer("attempt").notNull().default(0),
  startedAt: timestamp("started_at", { withTimezone: true }),
  claimToken: uuid("claim_token"),
  claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("uq_runs_tenant_id").on(table.tenantId, table.id),
  foreignKey({ name: "runs_tenant_dataset_fk", columns: [table.tenantId, table.datasetId], foreignColumns: datasetTenantKey() }),
  index("idx_runs_status_created").on(table.status, table.createdAt),
  index("idx_runs_expired_claims").on(table.claimExpiresAt, table.createdAt).where(sql`status = 'running'`),
  index("idx_runs_tenant_created").on(table.tenantId, table.createdAt.desc()),
  pgPolicy("hc_runs", {
    as: "permissive", for: "all", to: hypercrawlApp,
    using: sql`tenant_id = hypercrawl.current_tenant_id()`,
    withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
  }),
]).enableRLS();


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
export type InstagramActionReceiptRow = typeof instagramActionReceipts.$inferSelect;
export type NewPlatformAccountRow = typeof platformAccounts.$inferInsert;

export type RunRow = typeof runs.$inferSelect;
export type NewRunRow = typeof runs.$inferInsert;

/** Explicit return type keeps the two table references out of an inference cycle. */
function datasetTenantKey(): [AnyPgColumn, AnyPgColumn] {
  return [datasets.tenantId, datasets.id];
}

/** One result container per run; both sides of its run association belong to one tenant. */
export const datasets = hypercrawlSchema.table("datasets", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  runId: uuid("run_id").notNull(),
  itemCount: integer("item_count").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  /** Set for page scrapes from the Collector: reads hide the row after this, and a sweep deletes it. */
  expiresAt: timestamp("expires_at", { withTimezone: true }),
}, (table) => [
  unique("uq_datasets_tenant_id").on(table.tenantId, table.id),
  index("idx_datasets_expires_at").on(table.expiresAt).where(sql`expires_at IS NOT NULL`),
  unique("uq_datasets_run").on(table.runId),
  index("idx_datasets_tenant_created").on(table.tenantId, table.createdAt.desc()),
  foreignKey({ name: "datasets_tenant_run_fk", columns: [table.tenantId, table.runId], foreignColumns: [runs.tenantId, runs.id] }).onDelete("cascade"),
  pgPolicy("hc_datasets", {
    as: "permissive", for: "all", to: hypercrawlApp,
    using: sql`tenant_id = hypercrawl.current_tenant_id()`,
    withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
  }),
]).enableRLS();

export type DatasetRow = typeof datasets.$inferSelect;
export type NewDatasetRow = typeof datasets.$inferInsert;

/** Ordered results remain attached to a dataset in the same tenant. */
export const datasetItems = hypercrawlSchema.table("dataset_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  datasetId: uuid("dataset_id").notNull(),
  seq: integer("seq").notNull(),
  data: jsonb("data").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("uq_dataset_items_dataset_seq").on(table.datasetId, table.seq),
  index("idx_dataset_items_dataset_seq").on(table.datasetId, table.seq),
  foreignKey({ name: "dataset_items_tenant_dataset_fk", columns: [table.tenantId, table.datasetId], foreignColumns: [datasets.tenantId, datasets.id] }).onDelete("cascade"),
  pgPolicy("hc_dataset_items", {
    as: "permissive", for: "all", to: hypercrawlApp,
    using: sql`tenant_id = hypercrawl.current_tenant_id()`,
    withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
  }),
]).enableRLS();

export type DatasetItemRow = typeof datasetItems.$inferSelect;
export type NewDatasetItemRow = typeof datasetItems.$inferInsert;

/** Persisted cron definitions feed the process-owned scheduler in a later slice. */
export const schedules = hypercrawlSchema.table("schedules", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  cron: text("cron").notNull(),
  timezone: text("timezone").notNull().default("UTC"),
  runKind: text("run_kind").notNull(),
  runInput: jsonb("run_input").notNull().default({}),
  enabled: boolean("enabled").notNull().default(true),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("idx_schedules_enabled_next").on(table.enabled, table.nextRunAt),
  index("idx_schedules_tenant_created").on(table.tenantId, table.createdAt.desc()),
  pgPolicy("hc_schedules", {
    as: "permissive", for: "all", to: hypercrawlApp,
    using: sql`tenant_id = hypercrawl.current_tenant_id()`,
    withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
  }),
]).enableRLS();

export type ScheduleRow = typeof schedules.$inferSelect;
export type NewScheduleRow = typeof schedules.$inferInsert;

/** Run event subscriptions; delivery rows will use the composite tenant key. */
export const webhooks = hypercrawlSchema.table("webhooks", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  event: text("event").notNull(),
  url: text("url").notNull(),
  secret: text("secret").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("uq_webhooks_tenant_id").on(table.tenantId, table.id),
  index("idx_webhooks_tenant_event").on(table.tenantId, table.event),
  index("idx_webhooks_tenant_created").on(table.tenantId, table.createdAt.desc()),
  pgPolicy("hc_webhooks", {
    as: "permissive", for: "all", to: hypercrawlApp,
    using: sql`tenant_id = hypercrawl.current_tenant_id()`,
    withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
  }),
]).enableRLS();

export type WebhookRow = typeof webhooks.$inferSelect;
export type NewWebhookRow = typeof webhooks.$inferInsert;

/** Delivery records attach to a subscription in the same tenant. */
export const webhookDeliveries = hypercrawlSchema.table("webhook_deliveries", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: text("tenant_id").notNull(),
  webhookId: uuid("webhook_id").notNull(),
  runId: uuid("run_id"),
  status: text("status").notNull().default("pending"),
  attempt: integer("attempt").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  responseStatus: integer("response_status"),
  claimToken: uuid("claim_token"),
  claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ name: "deliveries_tenant_webhook_fk", columns: [table.tenantId, table.webhookId], foreignColumns: [webhooks.tenantId, webhooks.id] }).onDelete("cascade"),
  foreignKey({ name: "deliveries_tenant_run_fk", columns: [table.tenantId, table.runId], foreignColumns: [runs.tenantId, runs.id] }).onDelete("cascade"),
  index("idx_webhook_deliveries_expired_claims").on(table.claimExpiresAt).where(sql`status = 'processing'`),
  unique("uq_webhook_deliveries_webhook_run").on(table.webhookId, table.runId),
  index("idx_webhook_deliveries_status_next").on(table.status, table.nextAttemptAt),
  pgPolicy("hc_webhook_deliveries", {
    as: "permissive", for: "all", to: hypercrawlApp,
    using: sql`tenant_id = hypercrawl.current_tenant_id()`,
    withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
  }),
]).enableRLS();

export type WebhookDeliveryRow = typeof webhookDeliveries.$inferSelect;
export type NewWebhookDeliveryRow = typeof webhookDeliveries.$inferInsert;

/**
 * OAuth 2.1 grants for the HTTP MCP connector: authorization codes, access
 * tokens and refresh tokens. Only sha256 hashes are stored. Every row is bound
 * to the tenant, user, client and resource that the consent step approved;
 * `family_id` ties a code to the tokens minted from it so reuse can revoke all.
 */
export const oauthTokens = hypercrawlSchema.table("oauth_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  clientId: text("client_id").notNull(),
  resource: text("resource").notNull(),
  familyId: uuid("family_id").notNull(),
  kind: text("kind").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  codeChallenge: text("code_challenge"),
  redirectUri: text("redirect_uri"),
  /** The API key the consent was approved with; revoking that key ends the grant. NULL for pre-scope grants. */
  apiKeyId: uuid("api_key_id").references(() => apiKeys.id, { onDelete: "cascade" }),
  /** Scopes granted at consent, a subset of the key's scopes at that time. */
  scopes: text("scopes").array().$type<ApiKeyScope[]>().notNull().default(sql`'{read,run,admin}'::text[]`),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("oauth_tokens_kind_check", sql`kind IN ('code', 'access', 'refresh')`),
  check("oauth_tokens_scopes_check", sql`scopes <@ ARRAY['read','run','admin']::text[]`),
  index("idx_oauth_tokens_tenant_family").on(table.tenantId, table.familyId),
  pgPolicy("hc_oauth_tokens", {
    as: "permissive", for: "all", to: hypercrawlApp,
    using: sql`tenant_id = hypercrawl.current_tenant_id()`,
    withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
  }),
]).enableRLS();

export type OauthTokenRow = typeof oauthTokens.$inferSelect;

// =============================================================================
// SCALE AND QUOTAS (Phase 3 Q1)
// =============================================================================

const tenantRowPolicy = (name: string) => pgPolicy(name, {
  as: "permissive", for: "all", to: hypercrawlApp,
  using: sql`tenant_id = hypercrawl.current_tenant_id()`,
  withCheck: sql`tenant_id = hypercrawl.current_tenant_id()`,
});

/**
 * Per-tenant quota overrides. A NULL column falls back to the environment
 * default (HYPERCRAWL_QUOTA_*); 0 means unlimited. Operators write these rows
 * with the service role; the request path only reads them.
 */
export const tenantQuotas = hypercrawlSchema.table("tenant_quotas", {
  tenantId: text("tenant_id").primaryKey().references(() => tenants.id, { onDelete: "cascade" }),
  requestsPerMinute: integer("requests_per_minute"),
  burst: integer("burst"),
  maxBrowserContexts: integer("max_browser_contexts"),
  usdPerDay: doublePrecision("usd_per_day"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, () => [
  check("tenant_quotas_nonnegative", sql`coalesce(requests_per_minute, 0) >= 0 AND coalesce(burst, 0) >= 0 AND coalesce(max_browser_contexts, 0) >= 0 AND coalesce(usd_per_day, 0) >= 0`),
  tenantRowPolicy("hc_tenant_quotas"),
]).enableRLS();

/** Shared token bucket for the requests/minute quota, one row per tenant. */
export const tenantRateBuckets = hypercrawlSchema.table("tenant_rate_buckets", {
  tenantId: text("tenant_id").primaryKey().references(() => tenants.id, { onDelete: "cascade" }),
  tokens: doublePrecision("tokens").notNull(),
  refilledAt: timestamp("refilled_at", { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantRowPolicy("hc_tenant_rate_buckets")]).enableRLS();

/**
 * One row per open browser context (rendered fetch, interactive session, agent,
 * apply or account browser), shared by every replica so the per-tenant context
 * quota holds across the fleet. A replica renews its rows while the context is
 * open; a crashed replica's rows stop being renewed and stop counting once
 * `expires_at` (database clock) passes.
 */
export const tenantBrowserContexts = hypercrawlSchema.table("tenant_browser_contexts", {
  id: uuid("id").primaryKey(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  replica: text("replica").notNull(),
  kind: text("kind").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("idx_tenant_browser_contexts_live").on(table.tenantId, table.expiresAt),
  check("tenant_browser_contexts_kind", sql`kind IN ('render', 'session', 'agent', 'apply', 'account')`),
  tenantRowPolicy("hc_tenant_browser_contexts"),
]).enableRLS();

/**
 * One row per idempotency key of a script action (@hypercrawl/scripts, P7.3). The
 * runtime claims the key (INSERT ... ON CONFLICT DO NOTHING) right before the
 * script's first irreversible step and settles it afterwards; a repeat key returns
 * this row instead of acting again. A claim is never released, so a crash leaves
 * `pending`, which blocks a repeat rather than risking a double post.
 */
export const scriptActionReceipts = hypercrawlSchema.table("script_action_receipts", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  idempotencyKey: text("idempotency_key").notNull(),
  scriptId: text("script_id").notNull(),
  scriptVersion: integer("script_version").notNull(),
  status: text("status").notNull().default("pending"),
  result: jsonb("result"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("uq_script_action_receipts_tenant_key").on(table.tenantId, table.idempotencyKey),
  check("script_action_receipts_status", sql`status IN ('pending', 'succeeded', 'unverified', 'in_doubt')`),
  tenantRowPolicy("hc_script_action_receipts"),
]).enableRLS();

/** Synchronous (non-run) spend per tenant per UTC day, fed by the acquire metric. */
export const tenantSpendDaily = hypercrawlSchema.table("tenant_spend_daily", {
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  day: date("day").notNull(),
  usd: doublePrecision("usd").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ name: "tenant_spend_daily_pk", columns: [table.tenantId, table.day] }),
  check("tenant_spend_daily_nonnegative", sql`usd >= 0`),
  tenantRowPolicy("hc_tenant_spend_daily"),
]).enableRLS();

/**
 * Which replica owns a live MCP browser session. A request for that session
 * landing on another replica is forwarded to `owner_url`.
 */
export const mcpSessionOwners = hypercrawlSchema.table("mcp_session_owners", {
  sessionId: text("session_id").primaryKey(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  ownerUrl: text("owner_url").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("idx_mcp_session_owners_expires").on(table.expiresAt),
  tenantRowPolicy("hc_mcp_session_owners"),
]).enableRLS();

export type TenantQuotaRow = typeof tenantQuotas.$inferSelect;

// =============================================================================
// ROUTER REQUEST LOG
// =============================================================================

/**
 * Router request log (Phase 7 P7.5, @hypercrawl/router). One row per routed
 * request: the features the router saw (host, path template, intent, auth
 * state, page class, UTC hour), the candidate script/route it ran, the outcome
 * (success, fail, needs_reauthoring) and failure kind, latency and dollars
 * (metered proxy bytes priced at HYPERCRAWL_PROXY_USD_PER_GB plus model spend).
 * Router v0/v1 read the newest rows per candidate for (host, template, intent).
 * Not `request_log`, which is the older per-domain status log.
 */
export const routeRequests = hypercrawlSchema.table("route_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  host: text("host").notNull(),
  pathTemplate: text("path_template").notNull(),
  intent: text("intent").notNull(),
  authState: text("auth_state").notNull(),
  pageClass: text("page_class"),
  hour: integer("hour").notNull(),
  candidateId: text("candidate_id").notNull(),
  outcome: text("outcome").notNull(),
  failureKind: text("failure_kind"),
  latencyMs: integer("latency_ms").notNull(),
  proxyBytes: bigint("proxy_bytes", { mode: "number" }).notNull().default(0),
  proxyUsd: doublePrecision("proxy_usd").notNull().default(0),
  modelUsd: doublePrecision("model_usd").notNull().default(0),
  usd: doublePrecision("usd").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => [
  index("idx_route_requests_key").on(table.tenantId, table.host, table.pathTemplate, table.intent, table.candidateId, table.createdAt),
  check("route_requests_outcome", sql`outcome IN ('success', 'fail', 'needs_reauthoring')`),
  check("route_requests_auth_state", sql`auth_state IN ('anonymous', 'session', 'account', 'unknown')`),
  check("route_requests_hour", sql`hour BETWEEN 0 AND 23`),
  check("route_requests_nonnegative", sql`latency_ms >= 0 AND proxy_bytes >= 0 AND proxy_usd >= 0 AND model_usd >= 0 AND usd >= 0`),
  tenantRowPolicy("hc_route_requests"),
]).enableRLS();

export type RouteRequestRow = typeof routeRequests.$inferSelect;

/**
 * Authored action scripts (@hypercrawl/scripts, Phase 8 C3): one row per version of a
 * script a tenant authored (or a run healed), on its own host's version line (0031). The full Script, steps and selectors
 * included, is `script`; the latest version is the one that runs, and earlier versions
 * stay so a heal can be rolled back. A restart reads them back instead of re-authoring.
 */
export const authoredScripts = hypercrawlSchema.table("authored_scripts", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  scriptId: text("script_id").notNull(),
  version: integer("version").notNull(),
  host: text("host").notNull(),
  script: jsonb("script").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  // One version line per host the script was authored on (migration 0031).
  unique("uq_authored_scripts_tenant_script_host_version").on(table.tenantId, table.scriptId, table.host, table.version),
  check("authored_scripts_version_positive", sql`version > 0`),
  tenantRowPolicy("hc_authored_scripts"),
]).enableRLS();

export type AuthoredScriptRow = typeof authoredScripts.$inferSelect;
