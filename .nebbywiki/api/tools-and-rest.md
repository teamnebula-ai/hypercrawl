---
type: concept
title: MCP tools and REST API
description: The full hypercrawl_* MCP tool surface and the tenant-aware /v1/* REST façade
tags: [api, mcp, rest, tenancy, auth]
timestamp: 2026-08-29
---

hypercrawl exposes the same capabilities two ways: as MCP tools (for an agent talking JSON-RPC over
stdio or HTTP) and, for a subset, as plain HTTP routes (for non-MCP callers). Both are built in
`packages/mcp-server/src/index.ts` (`createServer`) and `rest-facade.ts`.

## MCP tools (`createServer`, `packages/mcp-server/src/index.ts`)

| Tool | Purpose | Notes |
|---|---|---|
| `hypercrawl_crawl` | Fetch one URL, return markdown or HTML | `includeData` also surfaces embedded JSON + detected frameworks (`index.ts:1021-1056`) |
| `hypercrawl_data` | 3-tier data waterfall for one URL | `learn=true` opens a one-time recording pass that persists a reusable API template (`index.ts:1058-1127`) |
| `hypercrawl_acquire` | The full capability ladder | See [The acquire ladder](../architecture/acquire-ladder.md) (`index.ts:1129-1167`) |
| `hypercrawl_platform` | Directly-addressed platform capability (no URL needed) | For requests the URL-driven ladder can't route — searches, hashtags, handles (`index.ts:938-1019`) |
| `hypercrawl_map` / `hypercrawl_crawl_site` | Multi-page discovery / discovery + per-page acquisition | See [Site crawling](../workflows/site-crawl-and-platforms.md) |
| `hypercrawl_tools` / `hypercrawl_extract` | List / run a learned selector template | Registered near `registerAnalyzeTools` |
| `hypercrawl_apply` | Fill and (optionally) submit a form via the execute-application orchestrator | `confirm` is threaded verbatim end to end; omitted ⇒ dry-run preview only (`buildApplyConfig`, `index.ts:449-464`) |
| `hypercrawl_browser_*` (15 tools) | Stateful multi-call browser session (`open`, then click/fill/read on the same tab) | `BrowserSessionStore`, capped by `HYPERCRAWL_MAX_SESSIONS` (default 4), idle-swept every 5 min (`index.ts:729-733`) |
| `hypercrawl_analyze` / `hypercrawl_quality` | Page structure / whether a stored template's selectors still resolve | `registerAnalyzeTools` |
| `hypercrawl_auth_save` / `_auth_list` | Save/list an authenticated per-domain session | Needs the Chrome Collector bridge; wired only via `hypercrawl serve` (CLI-injected, `AUTH_UNWIRED` message otherwise) |
| `hypercrawl_account_save` / `_list` / `_verify` | Enroll/list/live-verify a pooled per-platform login | Distinct from `auth_save` — per platform, not per domain (`index.ts:783-868`) |
| `hypercrawl_status` / `hypercrawl_metrics` / `_events` / `_speed` / `_setup` | Version, registry count, in-process observability | `registerOpsTools`, backed by an in-memory `EventRing` |

## The REST façade (`packages/mcp-server/src/rest-facade.ts`)

Non-MCP callers (NEBOS, Trigger.dev, scripts) drive the same engine over plain HTTP, mounted at
`/v1/*` when `hypercrawl serve --transport http` is running:

```
GET  /v1/health | /v1/healthz                          -> { ok: true }
GET  /v1/openapi.json                                   -> OpenAPI 3.1 document
GET  /v1/accounts                                        -> per-platform pool health + authenticatedCaptureAvailable
POST /v1/accounts        { platform, label, storageState } -> enroll a session the caller already holds
DELETE /v1/accounts       { platform, label }            -> remove one pooled account
POST /v1/crawl            { url, format? }               -> { url, markdown | html }
POST /v1/acquire          { url, intent? }               -> AcquireOutcome
POST /v1/search           { query, provider? }           -> { results }
POST /v1/instagram/discover { referenceUrl, searchTerms?, limit? } -> { profile, candidates }
```

`rest-facade.ts:122-238` is a straight `if (method && path)` dispatch — there's no router
abstraction. Two routes worth knowing before consuming them:

- **`/v1/accounts` (GET) answers `503`, not an empty list, when no account registry is configured**
  — "no accounts enrolled" and "no registry at all" are different facts for a caller deciding
  whether to prompt a user to log in.
- **`/v1/instagram/discover`** exists as its own route (not a generic `acquire` intent) because its
  consumer scores named fields on the response shape. Its `candidates` array is currently always
  `[]` — the Instagram provider has no search capability yet, so an empty list is the honest
  answer rather than a fabricated one. The profile carries both `followerCount` and
  `followersCount`/`followers` spellings deliberately, because a known consumer reads the plural
  form and a silent mismatch would score every account as zero followers.

### Auth: per-request tenancy, not a process constant

The bearer API key resolves to a tenant, and the request runs under *that* tenant via
`AsyncLocalStorage` (`currentTenant()` / `runWithTenant`, referenced from `packages/cli/src/index.ts:365`),
so one process serves many tenants. Key points:

- Resolution **fails closed**: an absent or unknown key on an authed route is `401`, never a
  fallback tenant.
- Only the API key's `sha256` hash is stored (`packages/registry/src/api-keys.ts`); the raw
  `hc_<48hex>` key is shown once, at `hypercrawl apikey create` time.
- `HYPERCRAWL_AUTH_DISABLED=1` skips auth for local dev but is **enforced to loopback peers** — a
  request from a non-loopback address still needs a key even with the flag set.
- Request bodies are capped at 1 MiB and rejected (`413`) **before** the auth check, so exhausting
  memory needs no key.
- API keys carry per-route permission scopes; an empty list means full access, a scoped key gets
  `403` outside its listed routes.
- An authed route with no key store configured (no `DATABASE_URL`) returns `503`, not a misleading
  `401`/`500`.

The MCP HTTP transport (the `/mcp` endpoint, separate from `/v1/*`) instead uses a Firebase Auth ID
token gate (`packages/cli/src/auth-gate.ts`) and the process-default tenant — it predates the
per-request `/v1/*` tenancy and is unchanged by it.

## Backlog
- `hypercrawl_apply` / the execute-application orchestrator (field-map + long-tail agent + confirm
  gate) deserves its own workflow page once more of the agent-fill path is exercised in practice.
