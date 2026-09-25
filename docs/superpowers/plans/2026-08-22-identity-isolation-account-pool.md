# Identity Isolation + Account Pool — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give HyperCrawl a pool of authenticated per-platform accounts, each pinned to a sticky residential exit and wearing a coherent, isolated browser identity, so native extraction from the ban-heavy platforms (Instagram, LinkedIn, Facebook, X) survives individual account bans without correlating the pool as a unit. This is the enabling foundation for the hard natives in [Plan 4](2026-08-22-medium-hard-natives.md) — it does not itself add a platform.

**Architecture:** A new `platform_accounts` table (many-per-platform, independent health) sits alongside the existing single-per-`(tenant,domain)` `sessions` table. A pure `AccountPool` selector (LRU among healthy, honoring cooldown) hands a provider an account handle: its encrypted `storageState`, its sticky `proxy_url`, and a named browser profile. Ban and rate-limit signals feed back into per-account health. When no healthy account exists, the provider degrades to `unblockerFetch` and tags `engine: "native:degraded-unblocker"` — loud and non-fatal, never a silent empty result. Identity isolation (WebRTC + WebGL spoofing coupled to the sampled fingerprint, sticky-per-account proxy, named profiles) is a hard prerequisite: pooling accounts *without* it actively causes correlated bans.

**Tech Stack:** TypeScript 5.7 (`strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `moduleResolution: "Bundler"`), Node ≥ 20, npm workspaces, vitest 4, drizzle-orm (Postgres), zod 3.

Implements milestones **4.5 (identity isolation)** and **5 (account pool)** of
[`docs/superpowers/specs/2026-08-07-native-platform-providers-design.md`](../specs/2026-08-07-native-platform-providers-design.md).

## Global Constraints

- **ESM with explicit `.js` extensions** on every relative import, including in TS source. Match the existing convention.
- **`verbatimModuleSyntax`** — type-only imports MUST use `import type`.
- **`noUncheckedIndexedAccess`** — every index/lookup is `T | undefined`; narrow or `!`.
- **Tests colocated**, `foo.ts` ↔ `foo.test.ts`. `npx vitest run <path>`; `pool: "forks"`, `fileParallelism: false` — do not change.
- **Typecheck clean** (`npx tsc -p tsconfig.json`) before every commit. Conventional Commits. `--no-verify` prohibited.
- **RLS on every new table**: `tenant_id` column, `pgPolicy` comparing `tenant_id = current_tenant_id()`, snake_case DB names — follow the existing `db/src/schema.ts` pattern exactly.
- **No behavior change without the pool configured.** With zero accounts for a platform, every provider path is byte-identical to today (bridge/degraded), so nothing regresses before accounts are sourced.
- **Branch.** All work lands on `feat/be-native-migration` (draft PR opened on first commit).

## Phase A prerequisite: land the stranded identity branches

Milestone 4.5 is mostly already written on unmerged branches. Integrate them FIRST, one merge at a time, tests green between each. Merge order (accounts for the stacking discovered 2026-08-22):

- [ ] **A1** Merge `feat/be-fingerprint-variation` (independent; adds `core/src/fingerprint.ts` — 5 coherent profiles, `sampleFingerprint`, per-context `applyStealth`). Run `npx vitest run packages/core`.
- [ ] **A2** Merge `feat/be-sticky-proxy-sessions` (stacked — brings `browser-profile-cookie-import`, `attach-running-browser`/CDP `connectOverCDP`, and the sticky `withProxySession` in one merge). Resolve `README.md` conflicts by keeping both roadmap edits. Run `npx vitest run packages/core packages/cli`.
- [ ] **A3** Merge the escalation infra: take `feat/be-crawl-politeness` (it already contains a captcha-rung commit + the per-host `throttle.ts`); do NOT also merge `feat/be-captcha-rung` separately — verify the two captcha implementations are equivalent and keep politeness's. Run `npx vitest run packages/core packages/mcp-server`.

## File Structure

| File | Responsibility |
|---|---|
| `packages/db/src/schema.ts` | Add `platformAccounts` table + RLS policy (edit). |
| `packages/db/migrations/*` | Generated migration for `platform_accounts`. |
| `packages/registry/src/accounts.ts` | Encrypted CRUD for accounts (mirror `sessions.ts`: AES-256-GCM `storage_state_encrypted`, `SESSION_ENC_KEY`, SERVICE client + explicit `tenant_id` filter). |
| `packages/platforms/src/pool.ts` | Pure `AccountPool`: `select`, `markOk`, `markCooling`, `markBanned`, `degrade`. No DB, no clock — both injected. |
| `packages/platforms/src/pool.test.ts` | Selection / ban / cooldown / degradation, pure, injected clock. |
| `packages/core/src/stealth.ts` | Verify + complete WebRTC + WebGL spoofs; couple UA/viewport/timezone/locale to the sampled fingerprint profile (closes the cross-layer gap). |
| `packages/core/src/profile.ts` | Named browser profiles: one persistent profile dir per account label. |

## Tasks

- [ ] **1. Coherence fix (M4.5).** After A1, couple the HTTP `User-Agent`, viewport, timezone, and `Accept-Language` to `sampleFingerprint()`’s chosen profile so a Win32/RTX profile no longer ships a macOS UA + 1366×900 viewport. Add a `fingerprint.test.ts` case asserting UA↔platform↔screen agreement.
- [ ] **2. WebRTC + WebGL isolation (M4.5).** Confirm `stealth.ts` WebRTC leak-block covers the pooled-proxy case (no host IP through the proxy); make the WebGL vendor/renderer come from the account’s pinned profile, not a global constant. Test: two profiles yield distinct, self-consistent WebGL + no RTC host candidate.
- [ ] **3. Named profiles (M4.5).** `profile.ts` maps an account label → a stable on-disk profile dir (persistent context), so cookies/fingerprint stay pinned per account across runs. Bound by an env cap.
- [ ] **4. Schema (M5).** Add `platform_accounts` per the spec data model: `id, tenant_id, platform, label, storage_state_encrypted bytea, proxy_url, health (healthy|cooling|banned|unverified), ban_count, last_ok_at, cooldown_until`. RLS policy `hc_platform_accounts`. Generate + check in the migration. Deliberately NOT a widening of `sessions` (that table’s `(tenant,domain)` uniqueness is load-bearing).
- [ ] **5. Encrypted account store (M5).** `registry/src/accounts.ts`: `list(tenant, platform)`, `put(...)`, `markHealth(...)`, mirroring `sessions.ts` crypto exactly.
- [ ] **6. Pure AccountPool (M5).** `pool.ts`: `select(platform)` = LRU among `health='healthy'` with `cooldown_until <= now`; `markBanned` sets `banned` + `ban_count++` and the caller retries on the next healthy account; `markCooling` sets `cooling` + `cooldown_until = now+30m`; `degrade()` returns the unblocker path with `engine:"native:degraded-unblocker"`. All pure, clock injected. Full unit coverage.
- [ ] **7. Sticky pairing (M5).** On selection, pin the account’s `proxy_url` through `withProxySession` (from A2) so every request for that account exits the same residential IP — rotating an account across IPs is itself a ban signal.
- [ ] **8. Provider context wiring.** Extend `PlatformContext` with an optional account handle (`account?: {storageState, proxyUrl, profile}`) so a provider’s `fetch` runs under a pooled identity when one exists, and falls back to bridge/degraded when it does not. No provider is forced to use it (public-data providers ignore it).

## Testing

- **Pool** — pure: selection order, ban→retry-next, cooldown expiry, degradation path, empty-pool. No network.
- **Identity isolation** — two account profiles produce non-correlatable signals (distinct coherent WebGL, no shared host IP via WebRTC, distinct sticky exits). Smoke script under `scripts/`, not CI.
- **Crypto** — `accounts.ts` round-trips storageState through AES-256-GCM identically to `sessions.ts`.

## Exit gate

The pool survives a simulated ban without failing the run (bans one account, the next healthy account serves it), and two pooled accounts share no correlatable identity signal. No account configured ⇒ behavior byte-identical to today.
