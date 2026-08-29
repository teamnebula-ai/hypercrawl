---
type: concept
title: Data model — the hypercrawl Postgres schema
description: The 8-table multi-tenant schema, RLS isolation, and the registry package that owns it
tags: [data-model, postgres, drizzle, rls, multi-tenancy, encryption]
timestamp: 2026-08-29
---

Every table lives in a dedicated `hypercrawl` Postgres schema (`packages/db/src/schema.ts:50`), not
`public` — deliberately, so hypercrawl can be embedded inside a host application's own database
(EngageMate is the first consumer to do this) without colliding on common table names like `users`,
`sessions`, `api_keys`, `tenants`. Migration `0004` moves the original `public`-schema tables into
`hypercrawl` only in databases hypercrawl itself created (detected by the presence of
`public.registry_entries` + `public.capability_memory`); in a host database the check fails and
`public` is left alone. See the README's "Embedding in a host application's database" section for
the full migration-ordering story.

## Tables

| Table | Rows represent | Key columns |
|---|---|---|
| `tenants` | The root of multi-tenancy; `id` **is** the tenant id | `slug`, `settings` jsonb |
| `users` | Global, readable by all app-role queries (needed for FK joins) | `activeTenantId` |
| `api_keys` | REST façade credentials | `keyHash` (sha256 only), `permissions[]`, `expiresAt` |
| `registry_entries` | Per-tenant learned extraction/crawl templates | unique on (tenant, domain, urlPattern); `data` jsonb holds the full `Template` |
| `request_log` | Per-request audit trail | (tenant, ts, domain, status) |
| `sessions` | Encrypted authenticated browser storage state, one per (tenant, domain) | `storageStateEncrypted` bytea |
| `capability_memory` | Per-(tenant, domain, pageType, tier) success/attempt stats | drives ladder cold-start, see [The acquire ladder](../architecture/acquire-ladder.md) |
| `crawl_snapshots` | Latest `{url: hash}` baseline per tracked stream | unique on (tenant, streamKey); backs `hypercrawl_crawl_site`'s change tracking |
| `platform_accounts` | Pool of authenticated per-platform logins (IG/X/FB/LinkedIn) | `health` (healthy\|cooling\|banned\|unverified), `proxyUrl` (sticky exit), `banCount` |

Every table **enables RLS** and carries a `pgPolicy` predicate of `tenant_id = current_tenant_id()`
(`tenants` compares on `id` directly since it *is* the tenant). `current_tenant_id()` is a SQL
helper installed by the RLS bootstrap (`packages/db/src/scripts/apply-rls.ts` /
`packages/db/drizzle/rls_bootstrap.sql`) that reads a `app.current_tenant_id` session GUC.

`platform_accounts` is deliberately **not** a widening of `sessions`: `sessions` is unique on
(tenant, domain) — one state per domain — while the account pool is many-per-platform with
independent health, so it needed its own table (`schema.ts:365-374`).

## The `registry` package: the only code that touches these tables

`packages/registry/src/` is a thin, per-method-tenant-scoped store layer. Because its client
bypasses RLS (a service-role connection), **isolation is enforced in code, not by policy** — every
method takes `tenantId` as an explicit first argument and filters on it.

| File | Store | Table |
|---|---|---|
| `store.ts` (`Registry`) | Learned templates + request audit | `registry_entries`, `request_log` |
| `sessions.ts` (`SessionStore`) | Per-domain authenticated sessions | `sessions` |
| `accounts.ts` (`AccountStore`) | Per-platform account pool | `platform_accounts` |
| `api-keys.ts` (`ApiKeyStore`) | REST API keys | `api_keys` |
| `capability.ts` (`CapabilityMemory`, + pure `pickStartRung`/`coldStartRung`) | Ladder rung stats | `capability_memory` |
| `snapshots.ts` (`SnapshotStore`) | Crawl change-tracking baselines | `crawl_snapshots` |
| `promote.ts` | Pure selector self-repair logic (appends a healed selector as a fallback, bumps template version); `Registry.promoteHealedSelector` is the thin DB wrapper | `registry_entries` |

`AccountStore.listMeta` (metadata only, no decryption) is kept separate from `AccountStore.getState`
(decrypts) so a selection scan (picking the least-recently-used healthy account for a platform)
never touches ciphertext it doesn't need.

## Encryption: `packages/registry/src/crypto.ts`

Both `sessions.ts` and `accounts.ts` share the same AES-256-GCM helpers, `encryptJson`/
`decryptJson`. Ciphertext blob layout: `[12-byte IV][16-byte GCM tag][ciphertext]`. The key comes
from `SESSION_ENC_KEY` (hex or base64, must decode to exactly 32 bytes), read **lazily on first
use, never at import** — and never itself stored in the database. Postgres RLS grants additionally
revoke the app role's read of the ciphertext columns directly (the RLS bootstrap script), so the
encrypted blob is defense-in-depth on top of column-level revocation, not the only barrier.

## Backlog
- A short worked example of `current_tenant_id()` / `withTenantContext()` request-scoping (where in
  `mcp-server` the GUC actually gets set per request) would tighten the link between
  [MCP tools and REST API](../api/tools-and-rest.md)'s tenancy section and this schema.
