# HyperCrawl

Self-hosted, cookie-aware web-automation engine. Turns any website into callable MCP tools
(DOM-selector based), runs them headlessly with stealth on our own servers, and pulls live
auth cookies on-demand from a real logged-in browser. Internal NEB tool — today it delegates
LinkedIn to Apify actors and otherwise runs on its own engine.

Status: production on the `hypercrawl-vm` GCE VM (Caddy auto-TLS + Firebase-Auth gate, `hypercrawl.service`). Capabilities: the `acquire()` capability ladder (`hypercrawl_acquire` — API replay/hydration → learned tool → DOM agent → set-of-marks → vision → specialist), multi-page discovery (`hypercrawl_map`, `hypercrawl_crawl_site`), cross-crawl change tracking (stateless `previousHashes` or DB-backed `track` streams, both intents), web search (`hypercrawl_search`), plus HTTP MCP transport, block-aware search with proxy-exit rotation, ProxyPool, and the Apify fallback adapter. See `docs/USAGE.md` (tools) and `deploy/gcp/README.md` (deploy/update — includes the required `npm install` + `npx playwright install` steps).

## Roadmap: native platform providers

Design approved 2026-08-07:
[`docs/superpowers/specs/2026-08-07-native-platform-providers-design.md`](docs/superpowers/specs/2026-08-07-native-platform-providers-design.md).

Three layers, replacing the Apify delegation in `packages/core/src/specialists.ts` with HyperCrawl's
own engines:

1. **Native platform providers** — Instagram, LinkedIn, TikTok, Reddit, X, beehiiv, Facebook, behind
   one `PlatformProvider` contract that returns **structured records** rather than the
   rendered-to-HTML payload the current specialist emits. The private-API loop this depends on
   (`recordApiTraffic` → `learnApiFromCaptured` → `replayApi`) already exists and is generic; only a
   per-platform mapper is new.
2. **Run primitives** — runs, schedules, datasets, webhooks on a Postgres claim queue
   (`FOR UPDATE SKIP LOCKED`), so an in-process executor can split into a separate worker unit
   without code changes. This is what makes scheduled recrawl → diff → alert possible.
3. **Ghost parity** — the full `gotghost.io` MCP surface, plus nine runtime gaps identified against
   the recon doc. Two of them (WebRTC and WebGL spoofing) are prerequisites for the account pool
   rather than cosmetic: without them, every pooled account leaks the same host IP and burns as a
   unit.

Requires Postgres in production, which the current GCP deploy does not provision — see milestone 0.

### Implementation plans

The spec's nine milestones cover three independent subsystems, so they split into five plans. Each
ships working software on its own:

| Plan | Covers | Status | Blocked on |
|---|---|---|---|
| [1 — Platform provider contract](docs/superpowers/plans/2026-08-07-platform-provider-contract.md) | Structured `PlatformProvider`, LinkedIn migration, native beehiiv + Reddit, `hypercrawl_platform` | **implemented** | — |
| [5 — Ghost browser surface](docs/superpowers/plans/2026-08-07-ghost-browser-surface.md) | Session handle + 15 browser tools, `analyze`/`quality`, auth + ops tools, response cache | written | nothing — DB-free |
| 2 — Run primitives | Runs, schedules, datasets, webhooks | not written | Postgres provisioned |
| 3 — Identity isolation + account pool | WebRTC/WebGL spoofing, sticky proxies, `platform_accounts` | not written | accounts + residential IPs sourced |
| 4 — Medium/hard natives | TikTok, X, Instagram, LinkedIn, Facebook | not written | Plans 1 and 3 |

Plans 1 and 5 are both database-free and mutually independent, so they can run in parallel.

### Platform providers (Plan 1, shipped)

`packages/platforms/` replaces the old `core/specialists.ts`, whose `fetch()` returned HTML — which
forced `rung-runners.ts` to set `data: html`, flattening structured records into prose. Providers now
return `records[]` (the product) plus an optional `html` rendering (the markdown path).

| Provider | Engine | Capabilities | Short-circuits the ladder |
|---|---|---|---|
| `linkedin` | Apify (`harvestapi~*`) until milestone 7 | profile, company, posts | **yes** — the authwall defeats normal crawling |
| `beehiiv` | **native** — public RSS at `<origin>/feed` | posts | no |
| `reddit` | **native** — public `.json` on any listing | posts, search, comments | no |
| `luma` | **native** — public event metadata + authenticated owned guest export + published contact info | events, guests, **contact (new 2026-08)** | no |

The new `contact` capability returns ONLY explicitly published contact data (host/organizer emails,
public partner emails, official registration emails) found on event pages. This is categorically
different from scraping private member lists — it's for consented/public-facing outreach data.

Two entry points: URL-addressed through the `acquire()` ladder, and directly-addressed through the
`hypercrawl_platform` MCP tool — needed because "search Reddit for X" has no URL to match on.

`shortCircuits` is load-bearing. It marks a domain that WALLS normal crawling, which cold-starts the
ladder at rung 6. Setting it on a publicly-fetchable provider makes a single provider miss a hard
failure instead of falling back to the cheaper waterfall. A provider that routes by URL shape also
implements `capabilityForUrl()`, so the registry asks it what a URL means rather than guessing
`capabilities[0]`.

## Search at volume: proxy rotation

Search engines rate-limit by **exit IP**, not by query. From one address a run dies after
roughly fifteen queries, and it dies *quietly*: the interstitial Brave serves is ~73KB of
app shell, so the generic "tiny contentless stub" block heuristic never fires, the page
parses cleanly to zero organic results, and `hypercrawl_search` used to report
`{results: [], count: 0}` — a rate-limited run looking exactly like an exhaustive one.

`hypercrawl_search` now separates the two. A challenge page is only called blocked when a
challenge marker appears **and** nothing parsed (a results page may legitimately mention
"captcha"), so a genuine zero-hit query is never retried. A blocked SERP is retried from
the next exit in the rotation pool, and a run that stays blocked returns
`{blocked: true, attempts, error}` instead of a bare empty list.

Configure a pool one of two ways:

```bash
# Explicit list
HYPERCRAWL_PROXIES="http://user:pass@exit-a:80,http://user:pass@exit-b:80"

# Or a session template — residential vendors vary a session id inside the username
# to hand out distinct exits, so one credential becomes N of them.
HYPERCRAWL_PROXY_TEMPLATE="http://user-US-{session}:pass@p.webshare.io:80"
HYPERCRAWL_PROXY_POOL_SIZE=12   # default 10
```

`{session}` is substituted with 1..N. The template stays vendor-neutral — it covers
Webshare (`user-US-7`), Bright Data (`user-session-7`), and Apify
(`groups-RESIDENTIAL,session-7`) without core knowing any of them. A template *missing*
`{session}` expands to `[]` rather than N identical entries, which would look like a pool
while sharing one IP and burning it as a unit.

Retries cap at the pool size, and stay at 1 when no pool is configured, since same-IP
retries only waste time. Members rotate round-robin through the existing `ProxyPool`
circuit breaker, so an exit that starts failing is dropped and retried after a cooldown.

Measured on `site:instagram.com "<name>"` against a live engine: **0 results direct**
(captcha) vs **10/10 through a 12-exit US residential pool**. Note that residential
vendors commonly block `google.com` at CONNECT (Webshare returns 405), so pair the pool
with `provider: brave` or a self-hosted SearXNG rather than Google.

## Browser sessions

Beyond one-shot acquisition, HyperCrawl exposes a **stateful browser surface**: 15
`hypercrawl_browser_*` MCP tools that drive a single live page across many calls, so an
agent can read a page, click into it, fill a form, and submit — each step landing on the
same tab. `hypercrawl_browser_open` returns a `sessionId` every other tool takes.

Sessions are a bounded resource: each pins a real Chromium context, so the server caps
concurrency (`HYPERCRAWL_MAX_SESSIONS`, default 4) and sweeps sessions idle past five
minutes. Close yours when done. An unknown `sessionId` is a loud error, never a silently
fresh page.

Alongside them: `hypercrawl_analyze` / `hypercrawl_quality` (page structure, and whether a
stored template's selectors still resolve against the live page — the signal a redesign
broke it), `hypercrawl_auth_save` / `_auth_list`, and `hypercrawl_metrics` / `_events` /
`_speed` / `_setup` for in-process observability. Tool reference and every env var:
`docs/USAGE.md`.

Two capabilities are wired only when the server is started via `hypercrawl serve` — the
auth pair and `hypercrawl_setup` — because their implementations live in the CLI package.
Unwired, they say so rather than returning an empty result that would read as "nothing
configured".

**A saved session serves the host it was captured for and every host under it.**
`getSession` tries the exact host first, then each parent, stopping before a bare TLD, so a
login captured for `linkedin.com` now serves `www.linkedin.com`. It used to match the
domain string exactly: the lookup returned null, the context opened unauthenticated, and
the run ended on an authwall with nothing logged. That reads as an expired login, which
sends you to re-capture the session — the one action that cannot fix it. Exact-first is the
guarantee that matters when both are stored: a session deliberately saved for
`m.facebook.com` still beats the apex one. `sessionDomainCandidates` is pure and unit-tested.

**An agent that dies on its first model call now says why.** `AgentResult.error` carries the
message out when `stoppedReason` is `"error"`. The loop used to swallow it, so an expired
`ANTHROPIC_API_KEY`, a blocked endpoint and a malformed request all produced the same
`{stoppedReason: "error", steps: 0}` and were indistinguishable from a bug in the agent
itself.

## Testing

`npm test` runs everything. Two kinds of suite need more than Node:

- **Postgres-backed suites** (registry, sessions, the DB-touching CLI commands) start an
  ephemeral `postgres:16` via testcontainers. They need a reachable Docker daemon — the
  harness probes `DOCKER_HOST` and the usual sockets, Colima included — and
  `describe.skipIf` skips them cleanly where there is none, so a machine without Docker
  gets a green but *smaller* run. Check the skipped count before reading a pass as coverage.
- **Real-browser suites** drive the Playwright Chromium the crawler itself uses.

`packages/cli/src/authed-run.test.ts` is the end-to-end one: it runs `auth save` through
encrypted Postgres, resolves the session through the parent-domain walk, opens a real
Chromium context, and asserts against a local HTTP origin that decides what to serve by
reading the `Cookie` header it actually received. Its unauthenticated control asserts the
sign-in page rather than a thrown error, because a missed session never errors — that
silence is what made the bug expensive.

It also holds one opt-in case that talks to the real Anthropic API with a deliberately
invalid key, to prove a dead credential surfaces as a named `401 … authentication_error`
rather than a bare `"error"`. It is off by default since it needs outbound network:

```bash
HYPERCRAWL_E2E_LIVE=1 npm test
```

## Deploy to GCP

To run the full engine (including authed cookie-pull scraping) on a dedicated GCE VM with Caddy
auto-TLS and a Firebase Auth token gate, use the idempotent provisioning scripts and operator
runbook in [`deploy/gcp/README.md`](deploy/gcp/README.md). Design:
[`docs/superpowers/specs/2026-05-29-hypercrawl-gcp-deploy-design.md`](docs/superpowers/specs/2026-05-29-hypercrawl-gcp-deploy-design.md).
