# HyperCrawl

Self-hosted, cookie-aware web-automation engine. Turns any website into callable MCP tools
(DOM-selector based), runs them headlessly with stealth on our own servers, and pulls live
auth cookies on-demand from a real logged-in browser. Internal NEB tool — today it delegates
LinkedIn to Apify actors and otherwise runs on its own engine.

Status: production on the `hypercrawl-vm` GCE VM (Caddy auto-TLS + Firebase-Auth gate, `hypercrawl.service`). Capabilities: the `acquire()` capability ladder (`hypercrawl_acquire` — API replay/hydration → learned tool → DOM agent → set-of-marks → vision → specialist), multi-page discovery (`hypercrawl_map`, `hypercrawl_crawl_site`), cross-crawl change tracking (stateless `previousHashes` or DB-backed `track` streams, both intents), web search (`hypercrawl_search`), plus HTTP MCP transport, block-aware search with proxy-exit rotation, ProxyPool, and the Apify fallback adapter. See `docs/USAGE.md` (tools) and `deploy/gcp/README.md` (deploy/update — includes the required `npm install` + `npx playwright install` steps).

## Pending port: the SRC VM's REST facade and accounts work

`/opt/hypercrawl` on the SRC VM was never a git repository, and 49 source files
lived only there: the `/v1/*` REST facade with per-request tenancy, account
capture/probe/session, the registry accounts and api-keys tables, platform
providers for instagram/facebook/tiktok/x, and the CLI `account`,
`browser-cookies` and `session-resolve` commands.

They are preserved on `feat/upstream-src-vm-rest-facade` but are **not wired in
yet**, and that branch does not typecheck on its own: the files reference
exports the current `index.ts` files do not have. That is deliberate. The VM is
a fork -- behind `main` on the LLM chain (it predates `model-claude-cli.ts`,
`vision-transport-claude-cli.ts` and `toolgen/chain.ts`) and ahead of it on the
REST facade -- so copying it wholesale regresses `main`. The port is a separate
change.

Until it lands, `hypercrawl-vm` has no `/v1` handler, so anything calling
`/v1/instagram/discover` there gets a 401 from the MCP gate, not a route.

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

## LLM layer: Hermes with local Claude CLI failover

The autonomous DOM agent (acquire tier 3) needs an LLM. `HYPERCRAWL_LLM_PROVIDER`
selects it, and the two Hermes values differ only in what happens when Hermes is down:

| `HYPERCRAWL_LLM_PROVIDER` | Behavior |
|---|---|
| unset / anything unrecognized | Anthropic (`ANTHROPIC_API_KEY`) |
| `hermes` | Hermes only (`HERMES_LLM_URL`). A failure fails the tier. |
| `auto` | **Shim chain primary → local Claude Code CLI.** The full remote ladder lives inside the shim (see below). |

### Transport resilience

The Hermes HTTP transport retries **transient** failures (thrown fetch — DNS,
reset, timeout — plus `429` and `5xx`) with exponential backoff and jitter,
default 2 retries, and applies a per-attempt `AbortSignal.timeout` (default 60s)
because `fetch` has no timeout of its own.

It deliberately does **not** retry other `4xx`. A `401` from a bad bearer token
or a `400` from a malformed body will not fix itself; retrying would turn a
clear immediate error into a slow one *and* delay the failover that should
happen instead.

Backoff is intentionally short (250ms base). This absorbs a blip; it is not
meant to wait out an outage — under `auto`, every millisecond retrying is a
millisecond the fallback is not serving.

Why it exists: the production path resolves a Tailscale Funnel hostname, and
that hostname was observed intermittently returning NXDOMAIN (`curl_exit=6`)
while general DNS was healthy. A single miss previously failed the whole
DOM-agent tier. Tunable per call site via `retries` and `timeoutMs`.

`auto` was previously a silent synonym for `hermes` — it named a resilience the code
did not implement. It now wraps both in `model-failover.ts`, which:

- **latches** after the primary throws once, so a multi-step run does not pay the
  dead backend's timeout on every step (a DNS timeout is ~25s; across `maxSteps`
  that is minutes of pure latency for a backend already known to be down);
- logs the failover to stderr, because a silent fallback means nobody learns the
  primary is gone until the fallback breaks too;
- rethrows the **primary's** error when both are down, since that is the one naming
  the backend the operator actually configured.

The latch is per-model-instance and models are resolved per run, so a recovered
primary is picked up on the next run rather than being written off.

### The chain lives in the shim, not in every client

The remote ladder is built ONCE, inside neb-llm-shim (`deploy/neb-llm-shim/`),
not per consumer. Each shim tries Codex, then its own local Claude CLI, and —
when `NEB_LLM_NEXT_URL` is set — FORWARDS the request verbatim (`imageB64`
included) to the next shim in the chain, returning `via: "next:<downstream
leg>"` so a served-by-forward is never silent. A forwarded request carries
`x-neb-llm-forwarded: 1` and is never forwarded again: one hop max, so a
misconfigured NEXT cannot cycle.

Production chain: the neb-ops-gcp shim (Codex → Claude) forwards to
**src-llm-shim** on `screddy-consult` (`https://os.shawn-reddy.com/llm`, Caddy
`handle_path` fronting a loopback-bound instance of the same shim code,
`systemctl --user` unit `src-llm-shim` under the `hermes` user) — Claude-only,
its Hermes primary deliberately unconfigured so it never touches that box's own
Codex session. One POST to `HERMES_LLM_URL` carries all three remote legs;
verified live with a drill (both local legs killed →
`{"via":"next:claude-fallback"}`).

Clients therefore keep exactly ONE fallback of their own — the local Claude
CLI, which exists for the one failure the shim cannot cover: the shim being
unreachable at all. `HERMES_LLM_FALLBACK_URL` is no longer read by the DOM
path.

### Fallback of last resort: the local Claude Code CLI, not the Anthropic API

`auto`'s fallback (`model-claude-cli.ts`) spawns `claude -p` as a local
subprocess rather than calling `createAnthropicAgentModel` against the raw
Messages API. This is a deliberate substitution, not a stopgap:

**The two Claude auth shapes are not interchangeable.** A `CLAUDE_CODE_OAUTH_TOKEN`
(`sk-ant-oat01-...`) authenticates the CLI but returns `401` against the raw
Messages API. `hypercrawl-vm` has a working Claude Code login (installed
2026-06-08, finally authenticated headlessly via the long-existing
`CLAUDE_CODE_OAUTH_TOKEN` secret) but no separate `sk-ant-api03-...` API key —
so before this change, `auto`'s fallback was unusable on this exact box despite
Claude being right there and working.

Reuses `buildHermesPrompt`/`parseHermesAction` from `model-hermes.ts` rather than
reimplementing the ReAct-over-text contract — the CLI has no more of a native
tool-use channel than Hermes's HTTP endpoint does. It DOES use Claude's native
`--system-prompt` flag rather than folding system text into `-p`, unlike
Hermes's single-argument constraint: folding produced a real bug during
development, where Claude correctly refused a labelled
`[SYSTEM INSTRUCTIONS]` block inside user content as a prompt injection.

**Portability caveat.** Unlike the API-key path, this only works on a host where
`claude` is already installed and logged in. That is true of `hypercrawl-vm`
today. A future deploy target without that login would need either the same
setup repeated, or reverting `auto`'s fallback to
`createAnthropicAgentModel({ apiKey: env.ANTHROPIC_API_KEY })` for that host —
noted inline in `provider.ts` as the fallback-of-the-fallback.

No internal retry loop in the CLI transport: there is no observed flaky-network
failure mode motivating one (it is a local subprocess, not a call across a
Funnel hostname), and this model is already the last line — `model-failover.ts`
calls it only after the primary has thrown, and rethrows the primary's error if
this also fails rather than swallowing it.

**Why this exists.** `HERMES_LLM_URL` pointed at `neb-brain-hostinger`, decommissioned
2026-08-21, whose tailnet DNS stopped resolving; `ANTHROPIC_API_KEY` was separately
returning `401 API key is invalid` and remains unset today (see the CLI-fallback
section above for why that no longer matters). Because the provider resolved to
exactly one model with no fallback, tier 3 timed out on every call and the ladder
simply continued — `acquire()` returned tier-1 markdown and looked like it was
working. Note that `hypercrawl-vm` has no Tailscale client, so `HERMES_LLM_URL`
must be a publicly reachable endpoint (Tailscale Funnel), not a bare tailnet
address.

### Toolgen and the CLI ride the same ladder

`resolveToolgenClient` (template generation) and the CLI's `agent`/`generate`
commands now resolve their LLM exactly like the MCP server does: under `auto`
with `HERMES_LLM_URL`, the shim chain is the primary (the shim itself cascades
Codex → its Claude → the next shim) and the local Claude CLI is the single
client-side fallback. `hermes` stays strict; the Anthropic default is
unchanged. Before this, `generate` and the CLI `agent` command were hard-wired
to `ANTHROPIC_API_KEY` — dead on the production VM for months — even when the
Hermes path was configured and working.

### The vision rung can run on the Claude CLI too

`HYPERCRAWL_VISION_PROVIDER=claude-cli` backs the Computer-Use loop (acquire
tier 5, and `hypercrawl_agent` with `driver: "vision"`) with the local Claude
Code CLI instead of `client.beta.messages.create` — the last rung that was
still hard-wired to the raw API and therefore to this box's long-invalid
`ANTHROPIC_API_KEY`. Optional `HYPERCRAWL_VISION_CLI_MODEL` overrides the model
(default `claude-sonnet-5`). Default behavior without the env var is the raw
API, unchanged.

The CLI has no computer-use beta, so `vision-transport-claude-cli.ts` speaks
the protocol itself, one step per invocation: it takes the LATEST screenshot
from the transcript, writes it to a fresh temp dir, invokes `claude -p` with
a path-scoped permission rule (`--allowed-tools "Read(<tmpdir>/**)"`) so the
permission engine denies reads outside that dir — a bare `Read` allow is not
scoped by cwd, and screenshots are attacker-influenced content, so an on-screen
injection could otherwise exfiltrate host files through the summary — and
requires exactly one JSON action back — from
the dispatcher's own `ComputerAction` vocabulary — which it returns as a
fabricated `computer` tool_use block. One retry on a malformed reply with the
rejection quoted back, then a loud transport error (which beats spinning to
`maxSteps` on garbage).

Two caveats, both by construction:

- **`maxUsd` never trips under the CLI transport** — the CLI is flat-rate and
  reports zero token usage, so `maxSteps` is the effective guard.
- **A CLI spawn per vision step** (measured ~10s each on the DOM tier's
  sibling adapter): fine as the ladder's last resort, wrong for anything
  chatty. The raw-API path remains the default for a reason.

The SoM rung (tier 4) has the same injectable-transport shape and the same
dead-key coupling; it is NOT yet routed through the CLI — smaller change,
follow-up.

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

## Deploy to GCP

To run the full engine (including authed cookie-pull scraping) on a dedicated GCE VM with Caddy
auto-TLS and a Firebase Auth token gate, use the idempotent provisioning scripts and operator
runbook in [`deploy/gcp/README.md`](deploy/gcp/README.md). Design:
[`docs/superpowers/specs/2026-05-29-hypercrawl-gcp-deploy-design.md`](docs/superpowers/specs/2026-05-29-hypercrawl-gcp-deploy-design.md).
