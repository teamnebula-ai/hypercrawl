# Native Platform Providers, Run Primitives, and Ghost-Parity Surface

Design spec. Turns HyperCrawl into a self-sufficient scraping platform: native engines for seven
social/content platforms (no Apify), Apify-equivalent run/storage primitives, and the full Ghost
(`gotghost.io`) MCP tool surface.

Supersedes the delegation strategy documented in `packages/core/src/specialists.ts`, which routes
LinkedIn to Apify's `harvestapi` actors on the reasoning that the anti-detection arms race is not
worth running in-house. That reasoning is reversed here by explicit decision, and — as
[Finding 1](#finding-1-the-hard-part-is-already-built) shows — the substrate that makes it
tractable already exists.

## Goal

One HyperCrawl API that:

1. Extracts structured records from **Instagram, LinkedIn, TikTok, Reddit, X, beehiiv, Facebook**
   using HyperCrawl's own engines, with no per-result payment to a third-party actor marketplace.
2. Runs work **asynchronously and on a schedule**, storing results addressably (runs, datasets)
   and notifying on completion or change (webhooks) — the monitoring loop that motivated this work.
3. Exposes the **full Ghost MCP tool surface** so any page can be driven, extracted, monitored, and
   replayed.

## Scope decisions

Recorded because each was an explicit fork, and later readers will otherwise re-litigate them.

| Decision | Choice | Rejected alternative |
|---|---|---|
| Platform engines | **Native from the start** | Apify-backed adapters behind the same interface, native later where volume justifies |
| Ghost surface | **Full ~39-tool parity** | Browser primitives + monitors only |
| Marketplace / monetization | **Out of scope** | Actor catalog, pay-per-result billing, third-party publishing |
| Request Queue primitive | **Out of scope** | Apify-style distributed frontier |

Request Queue is excluded because `traverse.ts` runs its BFS frontier in-process and nothing in the
monitoring loop needs resumable or distributed crawls. Add it only when a single crawl must survive
a worker restart mid-run; that trigger has not occurred.

Key-Value Store is **partially** in scope: run input lives in a `jsonb` column on `runs`, and page
baselines already live in `crawl_snapshots`, so no general-purpose KVS is needed for the monitoring
loop. A `datasets`-adjacent blob store is required only for `ghost_screenshot` and `ghost_download`
artifacts (see [Layer 3](#layer-3--ghost-parity-surface)), and is scoped to those two tools.

## Finding 1: the hard part is already built

The expensive part of a native social scraper is not the HTTP client — it is discovering and
replaying the platform's *private* API (Instagram's `/api/v1/users/web_profile_info/`, TikTok's
`/api/post/item_list/`, LinkedIn's Voyager endpoints, X's GraphQL). HyperCrawl already implements
that loop, generically, and already wires it into `acquireData`:

| Capability | Module | Symbol |
|---|---|---|
| Record a platform's private API calls while a real browser drives its UI | `packages/core/src/network.ts` | `recordApiTraffic` |
| Distill captured traffic into a replayable template | `packages/core/src/waterfall.ts` | `learnApiFromCaptured` |
| Replay browserless with fresh cookies | `packages/core/src/api-replay.ts` | `replayApi` |
| Persist the learned template per `(tenant, domain, url_pattern)` | `packages/db/src/schema.ts` | `registryEntries` |
| Rotate IPs with circuit-breaking | `packages/core/src/proxy.ts` | `ProxyPool` |
| Escalate to residential on block | `packages/core/src/escalate.ts` | `looksBlocked` + escalation |
| Escalate to a managed unblocker | `packages/core/src/unblocker.ts` | `unblockerFetch` |
| Solve visible CAPTCHAs | `packages/core/src/captcha.ts` | `solveCaptchaOnPage` |
| Store authenticated browser state, encrypted | `packages/db/src/schema.ts` | `sessions` |

A native platform engine is therefore **five steps, four of which already exist**:

1. Obtain an authenticated session — `sessions` + the MV3 cookie collector.
2. Record the private API — `recordApiTraffic`.
3. Distill to a template — `learnApiFromCaptured`, stored in `registryEntries`.
4. Replay browserless at scale — `replayApi` + `ProxyPool` + escalation ladder.
5. **Map the platform's JSON shape to HyperCrawl records — new, per-platform.**

Only step 5 is per-platform code, estimated at roughly 200 LOC each. The recurring maintenance cost
is a mapper plus a re-learn when a platform changes its API, not a bespoke scraper rewritten from
scratch each time.

## Finding 2: the specialist contract destroys structure

`packages/mcp-server/src/rung-runners.ts:117`:

```ts
return { via: "specialist", data: html, markdown: html, costUsd, slotSeconds: 0 };
```

`specialists.ts` receives rich structured data from the LinkedIn actor — `followerCount`,
`experience[]`, `education[]`, engagement counts — renders it to HTML via `profileToHtml`, and that
HTML becomes both `data` and `markdown`.

For LinkedIn-as-a-readable-page this is tolerable. For seven social platforms it is backwards:
follower counts, engagement numbers, post timestamps, and hashtags **are** the product. Flattening
them into prose and re-extracting downstream is lossy and wasteful.

**The contract must change before six more platforms are added to it.** This is the first task in
the build order, and it is a prerequisite for everything in Layer 1.

## Architecture

Three layers. Layer 1 is independently valuable; Layer 2 unlocks the monitoring loop; Layer 3 is
mostly exposure of machinery that already exists.

### Layer 1 — Native platform providers

`specialists.ts` becomes a provider registry. New contract, in a new package
`packages/platforms/`:

```ts
export type PlatformCapability =
  | "profile" | "posts" | "search" | "comments" | "company" | "followers";

export interface PlatformRecord {
  /** Stable id within the platform (post id, profile id). */
  id: string;
  /** Canonical URL for this record, when one exists. */
  url?: string;
  /** Platform-specific structured fields, mapper-owned and documented per platform. */
  fields: Record<string, unknown>;
  /** When the platform says this was created. */
  createdAt?: string;
}

export interface PlatformResult {
  kind: PlatformCapability;
  /** The product. Never flattened to prose. */
  records: PlatformRecord[];
  /** Optional render so the existing markdown path keeps working unchanged. */
  html?: string;
  costUsd: number;
  /** Which engine produced this: "native" | "native:degraded-unblocker". */
  engine: string;
}

export interface PlatformRequest {
  capability: PlatformCapability;
  /** Either a URL (URL-addressed) or structured input (search/hashtag). */
  url?: string;
  input?: Record<string, unknown>;
  limit?: number;
}

export interface PlatformProvider {
  id: string;                                    // "instagram" | "tiktok" | ...
  matches(url: string): boolean;                 // URL-addressed entry
  capabilities: PlatformCapability[];            // directly-addressed entry
  fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null>;
}
```

Two entry points, because URL matching alone is insufficient:

- **URL-addressed** — `acquire()` hits a URL, `matches()` selects the provider. Preserves today's
  behavior.
- **Directly-addressed** — a new `hypercrawl_platform` MCP tool taking
  `{platform, capability, input}`. Required because "search Instagram for X" and "TikTok posts for
  hashtag Y" have no URL to match against. This is a genuine gap in the current specialist design,
  not just an ergonomic improvement.

`normalizeSpecialist` is replaced by `normalizePlatform`, which sets `data` to the structured
`records` array and `markdown` to `html` when the provider supplies it. The `RungResult` type
already carries both fields, so `acquire()` needs no change.

### Layer 2 — Run and storage primitives

A Postgres claim queue, so deployment topology stays reversible:

```sql
SELECT * FROM runs
 WHERE status = 'queued'
 ORDER BY created_at
 FOR UPDATE SKIP LOCKED
 LIMIT 1;
```

`SKIP LOCKED` means N workers are correct for any N, including N=1 in-process. Ship the executor
in-process inside `hypercrawl.service`; split to a `hypercrawl-worker.service` by running the same
binary with `--role worker` when browser crashes start taking down the MCP endpoint. That is a
config and systemd change, not a rewrite.

**Scheduler.** A tick every 30s claims schedules where `next_run_at <= now()`, creates a `runs` row,
and advances `next_run_at` from the cron expression in the schedule's stored timezone. This is a
scheduler, not a polling cron in the sense the workspace rules prohibit — it does not wake a machine
to check whether work exists; it is the mechanism by which scheduled work becomes runnable.

**Webhook delivery.** On run completion and on detected change, enqueue a `webhook_deliveries` row.
A delivery worker POSTs with an HMAC-SHA256 signature over the body using the webhook's stored
secret, retrying with exponential backoff (1m, 5m, 25m, 2h, 10h — five attempts) before marking the
delivery `failed`. Deliveries are recorded rather than fire-and-forget so a missed alert is
diagnosable.

### Layer 3 — Ghost parity surface

The recon doc (`docs/research/ghost-architecture-recon.md`) enumerates Ghost's tool surface.
HyperCrawl exposes 13 tools today. The relationship is **not** subset — HyperCrawl has capabilities
Ghost lacks (`acquire` ladder, capability memory, `crawl_site`, `map`, `apply`, `data`).

| Ghost group | Ghost tools | HyperCrawl today | Work |
|---|---|---|---|
| Browser primitives | `go`, `navigate`, `click`, `type`, `select`, `scroll`, `screenshot`, `extract_text`, `download`, `tab_open`, `tab_list`, `tab_close` | implemented inside the agent driver, **not exposed** | Expose as MCP tools over a session-scoped page handle |
| Search | `search` | `hypercrawl_search` | done |
| Toolgen / extraction | `find_and_generate`, `analyze`, `extract`, `tools`, `quality` | `generate`, `extract`, `tools` | Add `analyze` (page-structure report) and `quality` (score a generated tool against live DOM) |
| Auth / cookies | `cookie_sync`, `auth_save`, `auth_list` | `cookie_sync` MCP; `auth save`/`list` CLI-only | Expose the two auth commands as MCP tools |
| Macros | `macro_create`, `replay`, `batch`, `do` | `agent`, `apply` cover `do` | New `macros` table; record an interaction once, replay cheaply; `batch` fans a macro over inputs |
| Monitoring | `monitor_add`, `monitor_check`, `monitor_list`, `monitor_remove`, `monitor_health` | change tracking exists inside `crawl_site`; no lifecycle | Thin layer over Layer 2 schedules + `crawl_snapshots` |
| Research | `research`, `research_query`, `ultra_research` | `search` + `crawl_site` are the ingredients | Orchestration: query fan-out → acquire → synthesize |
| Ops | `status`, `setup`, `metrics`, `analytics`, `events`, `speed`, `export` | `status`; `observability.ts` internal | Expose metrics/events; `export` dumps a dataset |

**Session-scoped page handle.** The browser primitives are the substantive part. They require a
stateful page that survives across MCP calls — `ghost_click` then `ghost_type` must act on the same
page. Model this as an explicit `browser_session` resource with a TTL: `hypercrawl_browser_open`
returns a `sessionId`, every primitive takes it, and an idle sweep closes abandoned sessions. Bound
concurrent sessions with `HYPERCRAWL_MAX_SESSIONS` (default 4) because each holds a real Chromium
context on a single VM.

### Layer 3b — Runtime gaps against Ghost

The tool surface is only part of parity. Comparing the recon doc's env-var feature map against
HyperCrawl's actual surface found nine runtime capabilities Ghost has and HyperCrawl does not. They
are listed here rather than in a follow-up because one of them is load-bearing for Layer 1.

Not gaps — verified present: resilient selectors with ranked fallbacks and confidence
(`core/src/selector.ts` `rankedSelectors`), self-healing selector cascade (`core/src/heal.ts`, a
direct Ghost port whose `djb2` is byte-compatible), proxy pool with circuit breaker, challenge
handling, extension bridge, content hashing.

| Gap | Ghost surface | HyperCrawl today | Consequence |
|---|---|---|---|
| **WebRTC + WebGL spoofing** | 9 injected stealth scripts | 7: `canvas`, `audio`, `chrome`, `notification`, `plugins`, `screen`, `webdriver` | **Critical — see below** |
| Response cache | `GHOST_CACHE_TTL_MS`, `GHOST_CACHE_MAX_ENTRIES` | none (the only cache is an in-run capture map in `learn-browser.ts`) | Every monitor check refetches unconditionally |
| Resource blocking | `GHOST_BLOCK_RESOURCES` | none in `browser.ts` | Downloads images/fonts/media it discards — costly on metered residential bandwidth |
| Browser resource caps | `GHOST_MAX_CONTEXTS`, `GHOST_MAX_TABS` | none | Unbounded Chromium contexts on a single VM |
| Monitor throttling | `GHOST_MIN_INTERVAL`, `GHOST_MAX_CONCURRENT_CHECKS` | n/a | Nothing prevents every monitor firing simultaneously |
| File downloads | `ghost_download`, `GHOST_DOWNLOAD_DIR` | none | No download path; needed for the artifact store |
| Research session state | `research_sessions` table | none | Research would be stateless and non-resumable |
| Named browser profiles | `GHOST_PROFILE_NAME` | none | Directly useful for the account pool — one profile per account |
| Proxy strategy | `GHOST_PROXY_STRATEGY` | `ProxyPool` is round-robin only | No sticky-per-account or geo-targeted selection |
| Breaker tuning | `GHOST_CB_FAILURE_THRESHOLD`, `GHOST_CB_RESET_MS` | constructor options, not env-exposed | Thresholds cannot be tuned in production without a deploy |

**Why WebRTC is load-bearing rather than cosmetic.** A WebRTC leak reveals the host's real IP
*through* an HTTP proxy. The account pool pins each account to a sticky residential IP precisely so
the platform sees distinct, plausible origins. With WebRTC unpatched, Instagram and Facebook observe
the same `hypercrawl-vm` address behind every account in the pool — correlating them and burning the
pool as a unit rather than one account at a time. WebGL is the same class of problem, one tier less
severe: a constant GPU renderer string across every "distinct" account is a strong linkage signal.

**Sequencing consequence:** four of these form an *identity-isolation* set that exists solely to make
pooled accounts look independent — WebRTC spoofing, WebGL spoofing, sticky-per-account proxy
strategy, and named browser profiles. All four move out of the Ghost-parity milestone and become
prerequisites for milestone 5 (account pool). The remaining seven gaps stay in milestone 8.

## Data model

Ten new tables, following the existing pattern exactly: `tenant_id` on every row, RLS enabled, a
`pgPolicy` comparing `tenant_id = current_tenant_id()`, snake_case DB names.

| Table | Purpose | Key columns |
|---|---|---|
| `runs` | Async job lifecycle | `id`, `tenant_id`, `kind`, `input` jsonb, `status`, `dataset_id`, `cost_usd`, `started_at`, `finished_at`, `error`, `attempt` |
| `schedules` | Cron → run | `id`, `tenant_id`, `cron`, `timezone`, `run_kind`, `run_input` jsonb, `enabled`, `last_run_at`, `next_run_at` |
| `datasets` | Result container | `id`, `tenant_id`, `name`, `run_id`, `item_count`, `created_at` |
| `dataset_items` | Append-only results | `id`, `tenant_id`, `dataset_id`, `seq`, `data` jsonb, `created_at` |
| `webhooks` | Subscriptions | `id`, `tenant_id`, `event`, `url`, `secret`, `enabled` |
| `webhook_deliveries` | Delivery attempts | `id`, `tenant_id`, `webhook_id`, `run_id`, `status`, `attempt`, `next_attempt_at`, `response_status` |
| `platform_accounts` | Account pool | `id`, `tenant_id`, `platform`, `label`, `storage_state_encrypted` bytea, `proxy_url`, `health`, `ban_count`, `last_ok_at`, `cooldown_until` |
| `macros` | Recorded interactions | `id`, `tenant_id`, `name`, `domain`, `steps` jsonb, `version` |
| `monitors` | Change-watch lifecycle | `id`, `tenant_id`, `schedule_id`, `stream_key`, `target` jsonb, `notify` jsonb, `last_change_at` |
| `artifacts` | Screenshot/download blobs (milestone 8) | `id`, `tenant_id`, `run_id`, `kind`, `path`, `mime`, `bytes`, `created_at` |

`artifacts` is the narrow blob store referenced in [Scope decisions](#scope-decisions) — the only
key-value-shaped storage in this design, existing solely so `ghost_screenshot` and `ghost_download`
have somewhere to put bytes. It stores a path (local disk or GCS), never the blob itself, so no
general-purpose KVS is introduced. It ships with milestone 8, not earlier, because nothing before
milestone 8 produces artifacts.

`runs.status` is an enum-by-convention over `queued | running | succeeded | failed | aborted`.
`platform_accounts.health` over `healthy | cooling | banned | unverified`.

`platform_accounts` deliberately does not extend the existing `sessions` table: `sessions` is unique
on `(tenant_id, domain)` and holds exactly one storage state per domain, while an account pool is
inherently many-per-platform with independent health. Widening `sessions` would break the uniqueness
guarantee that `withTenantContext` consumers rely on.

## Account pool

The three hard platforms (Instagram, LinkedIn, Facebook) ban **accounts**, not only IP addresses.
Native extraction there needs a pool.

- **Pairing.** Each account is pinned to a sticky residential IP via `platform_accounts.proxy_url`.
  Rotating an account across IPs is itself a ban signal, so the pairing is stable for the account's
  lifetime.
- **Selection.** Least-recently-used among `health = 'healthy'` for the platform, respecting
  `cooldown_until`.
- **Ban detection.** Reuse `looksBlocked` plus platform-specific signals (Instagram's
  `challenge_required`, LinkedIn's authwall on an authenticated session). On detection: set
  `health = 'banned'`, increment `ban_count`, and retry the request on the next healthy account.
- **Cooldown.** A soft failure (rate limit) sets `health = 'cooling'` with
  `cooldown_until = now() + 30m` rather than burning the account.
- **Degradation (assumption).** When no healthy account exists for a platform, the provider falls
  back to `unblockerFetch` and reports `engine: "native:degraded-unblocker"`. This is slower, costs
  per request, and returns less data — but it is loud and non-fatal. This behavior is a design
  decision made in the absence of a stated account-sourcing plan; if accounts will always be
  available, the fallback is dead weight and can be dropped.

Sourcing accounts and residential IPs is an operational prerequisite, not a code deliverable. The
build order below sequences the hard three last so this can be arranged in parallel.

## Per-platform plan

Ordered by difficulty. Each ships as a `PlatformProvider` with the same contract.

| Platform | Access path | Auth | Difficulty | Notes |
|---|---|---|---|---|
| **beehiiv** | Public RSS + sitemap | none | Trivial | No viable Apify actor exists (all three have <5 monthly users and zero ratings), so native is the *only* good option here, not merely the chosen one. Reuses `sitemap.ts`. |
| **Reddit** | Public `.json` on any URL; public OAuth API for volume | none / app token | Trivial | No browser needed. Proves the provider contract end to end at near-zero risk. |
| **TikTok** | Web API `/api/post/item_list/` | none | Medium | Requires request signing (`X-Bogus` / `msToken`); signature scheme rotates and is the recurring maintenance cost. |
| **X** | GraphQL | guest token / bearer | Medium-hard | Aggressive rate limits; needs the account pool for sustained volume. |
| **Instagram** | `/api/v1/` web endpoints | session cookies + app id | Hard | Meta bans aggressively; account pool mandatory. |
| **LinkedIn** | Voyager API `/voyager/api/` | session + CSRF | Hard | Replaces the existing `harvestapi` specialist. Highest-value: drives NEBOS `ApifyLinkedIn` and newcalgon-hyperscale enrichment. |
| **Facebook** | GraphQL | session cookies | Hardest | Rotating `doc_id` per query; needs both page/profile and group coverage. |

**Migration constraint.** LinkedIn is the only platform with existing production consumers
(`specialists.ts`, NEBOS `ApifyLinkedIn`, newcalgon-hyperscale). Its native provider must emit
records that the existing `profileToHtml` / `companyToHtml` renderers can still consume, so the
markdown path is byte-comparable before the Apify path is removed. Keep both engines live behind the
provider until a comparison run over a fixed URL set matches.

## Error handling

- **Provider returns `null`** — inapplicable (no capability match, no account, no template). The
  `acquire()` ladder records a skip and climbs, exactly as `specialistFetch` does today.
- **Provider throws** — a rung failure. `classifyOutcome` already distinguishes transient flakes
  (5xx/timeout/network) from real failures so a blip cannot demote a good rung in capability memory.
  Native providers must surface transient errors as such rather than swallowing them; the current
  `specialists.ts` catches every error and returns `null`, which silently hides real breakage as
  "inapplicable" and must not be copied.
- **Learned template goes stale** — the platform changed its API. `replayApi` returns a non-2xx or a
  shape the mapper rejects. The provider re-learns once (browser + `recordApiTraffic`), then retries.
  If the re-learn also fails, fail loudly with `template_stale` rather than degrading to an empty
  result set. A silent empty array is the dangerous failure mode for a monitoring product.
- **Run failure** — `runs.status = 'failed'` with the error recorded, webhook fired. Runs are retried
  at most twice (`attempt` column); a third failure is terminal.
- **No healthy account** — degrade to unblocker (above) and mark the result's engine accordingly, so
  cost and quality regressions are attributable in the ledger.

## Testing

Follows the repo's existing split: pure logic unit-tested with fakes, browser-touching glue smoke-tested.

- **Provider contract** — a shared conformance suite every provider must pass (capability
  declaration matches behavior, `null` for inapplicable, structured records not prose, `costUsd`
  populated). Runs against fakes, no network.
- **Mappers** — golden-fixture tests: a captured platform JSON payload in, expected `PlatformRecord[]`
  out. These are the per-platform regression net and the thing that catches an API shape change.
- **Claim queue** — concurrency test proving two workers never claim the same run (`SKIP LOCKED`
  semantics against a real Postgres, alongside the existing `rls.test.ts`).
- **Scheduler** — pure `next_run_at` computation tested across DST boundaries in a non-UTC timezone;
  this is where cron schedulers reliably break.
- **Webhook delivery** — signature correctness and backoff schedule, with an injected clock.
- **Account pool** — selection, ban marking, cooldown expiry, and the degradation path, all pure.
- **LinkedIn parity** — the migration gate: native vs Apify over a fixed URL set, asserting the
  rendered markdown matches before the Apify path is removed.

Live end-to-end extraction against real platforms cannot be asserted in CI (accounts, IPs,
non-determinism). Each platform gets a manual smoke script under `scripts/` and a documented
verification run, mirroring how `learn-puppeteer.smoke.test.ts` is handled today.

## Build order

Sequenced so value lands before the hard platforms, and so the operational prerequisite (accounts,
residential IPs) can be arranged in parallel with early milestones.

| # | Milestone | Contents | Gate |
|---|---|---|---|
| 0 | **Postgres in production** | Provision the DB the GCP deploy currently lacks; run existing migrations | `track=true` works on `hypercrawl-vm` |
| 1 | **Structured provider contract** | `packages/platforms/`, `PlatformProvider`, `normalizePlatform`, migrate LinkedIn's Apify specialist onto it unchanged | Existing LinkedIn behavior byte-identical |
| 2 | **Trivial natives** | beehiiv (RSS/sitemap), Reddit (`.json`) + `hypercrawl_platform` tool | Two native providers pass the conformance suite |
| 3 | **Run primitives** | `runs`, `datasets`, `dataset_items`, claim queue, in-process executor | A crawl runs async and lands in a dataset |
| 4 | **Schedules + webhooks + monitors** | `schedules`, `webhooks`, `webhook_deliveries`, `monitors`, scheduler tick, delivery worker | A scheduled recrawl detects a change and fires a webhook — **the motivating loop closes here** |
| 4.5 | **Identity isolation** | WebRTC + WebGL stealth spoofs, sticky-per-account proxy strategy, named browser profiles | A pooled account's traffic shares no correlatable identity signal with its peers |
| 5 | **Account pool** | `platform_accounts`, selection, ban/cooldown, unblocker degradation | Pool survives a simulated ban without failing the run |
| 6 | **Medium natives** | TikTok, X | Conformance + golden fixtures |
| 7 | **Hard natives** | Instagram, LinkedIn, Facebook (pages + groups) | LinkedIn parity gate passes; Apify removed from `specialists.ts` |
| 8 | **Ghost surface + remaining gaps** | Browser primitives + session handle, macros, `analyze`/`quality`, auth tools, research + `research_sessions`, ops/export, downloads + `artifacts` store, response cache, resource blocking, browser caps, monitor throttling, breaker env exposure | Tool surface matches the recon enumeration; all Layer 3b gaps closed |

Milestone 4 closes the loop that motivated the project. Milestone 4.5 is a hard prerequisite for
milestone 5 rather than a nice-to-have: pooling accounts without WebRTC/WebGL isolation actively
*causes* correlated bans, so shipping 5 before 4.5 would be worse than not pooling at all.
Milestones 5–7 are where the ongoing operational cost lives. Milestone 8 is additive and can be
reordered or parallelized freely.

## Assumptions

1. **Postgres will be provisioned.** Every primitive here requires it. `deploy/gcp/README.md` does
   not mention `DATABASE_URL`, and all DB features are env-gated (`mcp-server/src/index.ts:384`,
   `:497`), so stateful change tracking is likely inert in production today. Milestone 0 exists to
   confirm and fix this; if the VM already has a DB, milestone 0 collapses to a verification step.
2. **Accounts and residential IPs will be sourced** for the hard three. The unblocker degradation
   path covers the gap but is not a substitute at volume.
3. **Single-VM deployment continues** near-term. The claim queue makes multi-worker correct whenever
   that changes, without code changes.
4. **"beehive" in the original request means beehiiv**, the newsletter platform. Every other named
   platform is unambiguous.

## Out of scope

Named explicitly so they are not re-proposed as gaps:

- Actor marketplace, third-party actor publishing, monetization, pay-per-result billing.
- Apify wire-compatible REST (`/v2/acts/...`). Consumers migrate to HyperCrawl's own API; a
  compatibility shim is a separate project if per-consumer migration proves too costly.
- Request Queue as a distributed frontier primitive.
- General-purpose Key-Value Store beyond the screenshot/download artifact store.
- Multi-region or autoscaled compute.
