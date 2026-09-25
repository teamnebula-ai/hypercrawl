# Medium + Hard Native Platforms — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship HyperCrawl-native engines for TikTok, X, Instagram, LinkedIn, and Facebook behind the existing `PlatformProvider` contract, replacing the third-party (Apify / Bright Data) path per platform. Each native engine is retained *alongside* its bridge until a parity run matches; only then is the bridge removed (strangler-fig). This makes HyperCrawl a native Apify replacement for the social platforms.

**Architecture:** Every engine is the spec’s five steps, four of which already exist generically: authenticated session (`sessions` / [account pool](2026-08-22-identity-isolation-account-pool.md)) → record the private API (`core/src/network.ts` `recordApiTraffic`) → distill a replayable template (`core/src/waterfall.ts` `learnApiFromCaptured`, persisted in `registry_entries`) → replay browserless at scale (`core/src/api-replay.ts` `replayApi` + `ProxyPool` + escalation) → **the one new per-platform piece: map the platform JSON to `PlatformRecord[]`** (~200 LOC each). A small per-platform **signer** is the other new piece where a platform demands request signing (TikTok `X-Bogus`/`msToken`, Facebook rotating `doc_id`). A `source` resolver selects `native` first and `bridge` on native failure/inapplicability, tagging `PlatformResult.engine` so every result is attributable.

**Tech Stack:** TypeScript 5.7 (`strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`), Node ≥ 20, npm workspaces, vitest 4, zod 3, cheerio 1.

Implements milestones **6 (medium natives)** and **7 (hard natives)** of
[`docs/superpowers/specs/2026-08-07-native-platform-providers-design.md`](../specs/2026-08-07-native-platform-providers-design.md). Depends on [Plan 3](2026-08-22-identity-isolation-account-pool.md) (account pool) for the hard three.

## Global Constraints

- ESM explicit `.js`; `verbatimModuleSyntax` (`import type`); `noUncheckedIndexedAccess`. Typecheck clean; Conventional Commits; `--no-verify` prohibited.
- **Structured records are the product** — a provider returning only HTML fails the conformance suite. `html` is an optional rendering.
- **Transient errors surface, never swallowed** — a `null` return means INAPPLICABLE only; a network/5xx must throw so `classifyOutcome` marks it a flake and capability memory is not poisoned.
- **Stale template fails loud** — when `replayApi` returns a non-2xx or a shape the mapper rejects, re-learn once (browser + `recordApiTraffic`); if that also fails, throw `template_stale`. A silent empty array is the dangerous failure for a monitoring product.
- **Bridge stays until parity.** Do not delete a platform’s Apify/Bright Data path until its parity gate passes. Removal is the last task of each platform, not the first.
- **Branch.** `feat/be-native-migration`.

## The strangler seam (shared, build first)

- [ ] **S1. `source` resolver.** In `packages/platforms/src/`, a `withBridgeFallback(native, bridge, { platform })` helper: run `native`; on `null`/`template_stale`/transient-after-retry, run `bridge`; set `engine` to `"native"` or `"apify:<actor>"` / `"unblocker"` accordingly. Env `HYPERCRAWL_PLATFORM_SOURCE_<id>` ∈ `native|bridge|auto` (default `auto`) forces a lane for testing/rollback.
- [ ] **S2. Native engine harness.** A `nativeEngine({ learnKey, mapper, signer? })` factory wrapping the record→learn→replay loop, so each provider supplies only its `learnKey` (host + url-pattern), its `mapper` (JSON → `PlatformRecord[]`), and an optional `signer`. Golden-fixture tested with a captured payload in, records out.

## Per-platform tasks (difficulty order)

### Milestone 6 — medium (no account pool required at low volume)

- [ ] **TikTok** — engine over the web API `/api/post/item_list/`; new `signers/tiktok.ts` computing `X-Bogus` + `msToken` (timestamps expire in minutes — sign per request, never batch). Mapper for video/post records (counts, timestamps, hashtags). Golden fixtures. This signer is the recurring maintenance surface; isolate it so a scheme change is a one-file fix.
- [ ] **X** — engine over GraphQL with a guest token (`activate.json` → bearer + guest id); mapper for tweet/profile records. Aggressive rate limits: wire the account pool as an *optional* volume booster, but guest-token path works standalone at low volume.

### Milestone 7 — hard (account pool mandatory — Plan 3)

- [ ] **Instagram** — engine over `/api/v1/` web endpoints; requires session cookies + app id from a pooled account. Ban detection hook: `challenge_required`. Mapper for profile/posts/followers.
- [ ] **LinkedIn (native)** — engine over Voyager `/voyager/api/` with session + CSRF from a pooled account, replacing the `harvestapi` actors in `packages/platforms/src/providers/linkedin.ts`. **Migration constraint:** the native provider must emit records the existing `profileToHtml`/`companyToHtml`/`postsToHtml` renderers consume unchanged, so the markdown path is byte-comparable.
- [ ] **Facebook** — engine over GraphQL with a pooled session; handle the rotating `doc_id` per query; cover both page/profile and group.

## Parity gates + bridge removal (last task per platform)

- [ ] **LinkedIn parity gate.** A script runs native vs Apify over a fixed URL set and asserts the rendered markdown matches, plus structured-field equivalence on `followerCount`/`experience`/`education`. Only on a pass: remove the `harvestapi` actor calls and drop `ctx.apifyToken` from `PlatformContext` (the "milestone 7" TODO in `linkedin.ts`).
- [ ] **Per-platform bridge removal.** For each other platform, once native has served in `auto` mode with an acceptable native-hit-rate over a verification window, flip default to `native` and delete the bridge lane.

## Testing

- **Conformance** — every provider passes the shared suite (capability↔behavior, `null` for inapplicable, structured records not prose, `costUsd` populated).
- **Mappers** — golden-fixture regression: captured platform JSON in, expected `PlatformRecord[]` out. This is the net that catches an API-shape change.
- **Signers** — TikTok signer unit-tested against a known-good `(input, timestamp) → signature` vector; a scheme bump updates the vector.
- **LinkedIn parity** — the migration gate above; blocks bridge removal.
- **Live extraction** — not in CI (accounts, IPs, non-determinism). Each platform gets a `scripts/` smoke + a documented verification run, mirroring `learn-puppeteer.smoke.test.ts`.

## Exit gate

All five platforms serve via their native engine in production; the Apify path is removed from `linkedin.ts` and no provider depends on `ctx.apifyToken`; every result carries an accurate `engine` tag.
