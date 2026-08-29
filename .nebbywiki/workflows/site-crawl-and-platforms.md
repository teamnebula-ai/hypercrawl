---
type: concept
title: Site crawling and platform providers
description: Multi-page discovery + stateful change tracking, and the native per-platform structured-data providers
tags: [workflow, crawl, traverse, change-tracking, platforms, account-pool]
timestamp: 2026-08-29
---

Two related but distinct multi-page workflows: crawling a site you don't have a specialized
provider for (`hypercrawl_map`/`hypercrawl_crawl_site`), and extracting structured data from a site
you do (`packages/platforms`, reached as ladder tier 6 or directly via `hypercrawl_platform`).

## Site crawl: `traverse.ts` + `site-tools.ts`

`traverse(seed, deps, opts)` (`packages/core/src/traverse.ts:53`) is a pure BFS: it dedups by URL,
processes the frontier in waves of `concurrency` (default 3 — deliberately conservative), awaits an
optional per-host `deps.throttle(url)` politeness gate before each fetch, and stops on
`max_pages`/`max_depth`/`time`, always reporting an explicit `stoppedReason` rather than silently
truncating. Per-host politeness (`HostThrottle`, `packages/core/src/throttle.ts`) is **opt-in** via
`HYPERCRAWL_CRAWL_DELAY_MS`/`HYPERCRAWL_CRAWL_JITTER_MS` — the crawl library never injects latency
by default, so it doesn't slow every caller including the async run executor.

`registerSiteTools` (`packages/mcp-server/src/site-tools.ts:298`) wires two tools on top of
`traverse()`:

- **`hypercrawl_map`** — discovery only: which URLs exist under a seed, optionally scoped by
  `extractLinks` and seeded from `robots.txt`/a sitemap.
- **`hypercrawl_crawl_site`** — discovery, then a **second pass**: for `intent: "data"`, it loops
  `runAcquire(url, ...)` (`site-tools.ts:570-573`) over every discovered URL — the same
  [acquire ladder](../architecture/acquire-ladder.md) `hypercrawl_acquire` uses for one page, run
  once per crawled page. Discovery and per-page acquisition are two separate passes, not fused into
  one BFS.

### Stateful change tracking

`track: true` loads a DB-backed baseline (`SnapshotStore`, table `crawl_snapshots`) keyed by
`streamKey` — either the caller's explicit `trackAs` or the default
`${origin}${pathname}#${intent}` — via `beginTracking` (`site-tools.ts:154`). Each crawled page is
classified against that baseline with `classifyChange`; `finishTracking` (`site-tools.ts:186`)
tallies new/changed/unchanged, computes `removed` via `removedUrls`, and saves the new baseline. The
whole tracking path is wrapped so a tracking failure degrades to a `note`/`error` field on the
result rather than failing the crawl itself.

Two intents never mix on one stream: a stored baseline's `intent` (markdown hash vs. data hash) that
doesn't match the current call's intent is treated as "no baseline" and overwritten, rather than
diffed against the wrong kind of hash. `track: true` **overrides** a caller-supplied
`previousHashes` (with a loud note in the result); `previousHashes` alone (no `track`) does one-shot
classification against the caller's own map with no persistence — useful for a caller that keeps its
own baseline elsewhere.

## Platform providers: `packages/platforms`

Where a site has a real API or a stable embedded-JSON shape, a `PlatformProvider` returns
`records[]` (the product) plus an optional `html` rendering (feeding the markdown path), instead of
the old approach of returning rendered HTML that downstream code had to re-flatten into prose.

| Provider | Engine | Capabilities | `shortCircuits` |
|---|---|---|---|
| `linkedin` | Native — logged-in AccountPool browser capturing the Voyager API | profile, company, posts | yes (authwall) |
| `beehiiv` | Native — public RSS at `<origin>/feed` | posts | no |
| `reddit` | Native — public `.json` on any listing + `about.json` | profile, posts, search, comments | no |
| `luma` | Native — public event metadata + authenticated guest export + published contact info | events, guests, contact | no |
| `tiktok` | Native — own browser + residential proxy, captures the signed `item_list` XHR | profile, posts | yes |
| `instagram` | Native — embedded profile JSON in rendered HTML (primary) + `web_profile_info` XHR (secondary) | profile, posts | yes |
| `x` | Native — intercepts the `UserTweets`/`UserByScreenName` GraphQL XHR | profile, posts | yes |
| `facebook` | Native — captures `/api/graphql/` feed pages (authed, AccountPool) | profile, posts | yes |

`shortCircuits` is load-bearing: it marks a domain that *walls* normal crawling, cold-starting the
acquire ladder straight at tier 6. Setting it on a provider that's actually publicly fetchable
(reddit, beehiiv, luma correctly leave it `false`) would turn any ordinary 404/429 on that provider
into a hard failure instead of a cheaper waterfall fallback.

Two entry points reach a provider: URL-addressed, through the acquire ladder
(`resolveProviderByUrl`); and directly-addressed, through `hypercrawl_platform`
(`resolveProviderById`) — needed because "search Reddit for X" has no URL to resolve against. A
provider that routes by URL shape also implements `capabilityForUrl()`, so the registry asks it what
a URL means instead of guessing `capabilities[0]`.

### Native social capture without a signer (Path B)

TikTok, Instagram, X, and Facebook are captured through HyperCrawl's **own** stealth browser over a
sticky residential proxy (`HYPERCRAWL_NATIVE_PROXY`) rather than reverse-engineering each platform's
request-signing scheme — the platform's own JS signs its requests, and hypercrawl just captures what
it fetches or embeds. Three capture seams carry this, all optional and only present when a proxy is
configured:

- `ctx.browserCapture(url, marker)` — the JSON body of the first XHR whose URL matches `marker`.
- `ctx.browserCaptureAll(url, marker, maxPages)` — same, but scrolls and collects every matching page
  (TikTok/X pagination).
- `ctx.browserRenderHtml(url)` — the fully-rendered document, for data embedded in a
  `<script type="application/json">` blob (Instagram's primary path).

### The AccountPool

Instagram and X login-wall an anonymous browser (TikTok doesn't). When `DATABASE_URL` is configured,
capture routes through the **AccountPool**: an account-aware layer selects the least-recently-used
*healthy* pooled account for the URL's platform (table `platform_accounts`, see
[Data model](../data-models/schema.md)), opens the stealth browser seeded with that account's
decrypted `storageState` and pinned to its sticky exit, runs the capture, then writes the health
transition back (`ok` → healthy, `empty` → cooling, `challenge` → banned). With no matching account
or no database, capture falls through to the anonymous path, so nothing regresses — it just returns
less for those platforms.

Accounts enroll via `hypercrawl account add` (CLI) or the `hypercrawl_account_save` MCP tool, both
capturing a logged-in session the same way `auth save` does (Chrome Collector extension, or
`--from-browser <name>` to read a profile's cookie DB directly). `hypercrawl account verify` drives
the saved session to a canonical profile and confirms the native engine actually extracts data
before real traffic depends on it. There is **no third-party fallback** — a native provider returns
its records or `null`; for the four login-walled platforms, a pooled account is required, not
optional.

## Backlog
- The nine-milestone native-platform-providers roadmap (run primitives on a Postgres claim queue,
  identity isolation / WebRTC+WebGL spoofing for the account pool) is tracked in
  `docs/superpowers/specs/2026-08-07-native-platform-providers-design.md` and its five linked plan
  docs — worth its own operations page once milestones 2-4 land.
