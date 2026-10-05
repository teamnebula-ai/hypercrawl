# HyperCrawl

Self-hosted, cookie-aware web-automation engine. Turns any website into callable MCP tools
(DOM-selector based), runs them headlessly with stealth on our own servers, and pulls live
auth cookies on-demand from a real logged-in browser. Internal NEB tool — today it delegates
LinkedIn to Apify actors and otherwise runs on its own engine.

Status: production on the `hypercrawl-vm` GCE VM (Caddy auto-TLS + Firebase-Auth gate, `hypercrawl.service`). Capabilities: the `acquire()` capability ladder (`hypercrawl_acquire` — API replay/hydration → learned tool → DOM agent → set-of-marks → vision → specialist), multi-page discovery (`hypercrawl_map`, `hypercrawl_crawl_site`), cross-crawl change tracking (stateless `previousHashes` or DB-backed `track` streams, both intents), web search (`hypercrawl_search`), plus HTTP MCP transport, block-aware search with proxy-exit rotation, ProxyPool, and the Apify fallback adapter. See `docs/USAGE.md` (tools) and `deploy/gcp/README.md` (deploy/update — includes the required `npm install` + `npx playwright install` steps).

One-shot CLI browser commands close pooled Chromium instances before exiting; the long-lived
`serve` command keeps its pools available for subsequent requests and closes them during shutdown.

## Stdio MCP for Qwen and local clients

The `hypercrawl-mcp` package runs as a local stdio MCP server. Add it to the client's user
settings with the built `hypercrawl-mcp` command and allowlist the tools the session needs:

```json
{
  "mcpServers": {
    "hypercrawl": {
      "command": "<hypercrawl-repo>/node_modules/.bin/hypercrawl-mcp",
      "cwd": "<hypercrawl-repo>",
      "includeTools": [
        "hypercrawl_status",
        "hypercrawl_crawl",
        "hypercrawl_extract",
        "hypercrawl_tools"
      ]
    }
  }
}
```

The allowlist keeps browser crawling and registry reads available while keeping agent generation,
cookie synchronization, and form submission out of a constrained local-model context. The package
keeps Puppeteer and its stealth plugin as runtime dependencies, so the stdio server completes its
MCP handshake across supported Node versions.

## Knowing whether a capture was authenticated: GET /v1/accounts

HyperCrawl's social providers can drive an authenticated account (a pooled
login pinned to a sticky residential exit) when the platform bans accounts
rather than IPs -- Instagram, X, Facebook, LinkedIn. When no healthy account
exists, capture falls back to anonymous browsing and every route still answers 200. Public profile data comes back, so it looks fine until something needs a
login.

`GET /v1/accounts` makes that visible: per-platform health counts and a top-level
`authenticatedCaptureAvailable`. It is authed and scoped (`accounts`), returns
credentials never (proxies by host only, session state not at all), and answers
503 -- not an empty pool -- when no registry is configured, because "no accounts"
and "no registry" are different facts to a caller deciding whether to prompt for
a login. `available` per platform is computed by asking the pool selector, not by
re-deriving eligibility, so it cannot drift from the policy that actually picks an
account.

Accounts are enrolled two ways. `hypercrawl_account_save` (MCP) CAPTURES a session
from a live browser and needs the Chrome Collector on the same host. `POST
/v1/accounts` ENROLLS a session the caller already holds -- a Playwright-shape
`{cookies, origins}` storageState -- and needs no Collector, which is how a
consumer like EngageMate (holding its own connected Instagram session) fills the
pool over REST. The session is encrypted at rest (`SESSION_ENC_KEY`, AES) and is
never returned. `DELETE /v1/accounts` removes one by `{platform, label}`. The live
pool on hypercrawl-vm currently holds zero accounts; these routes are how it gets
filled.

## Private SearXNG is the first search engine, when configured

`HYPERCRAWL_SEARXNG_URL` points at a private SearXNG node, and search tries it
before any public engine. It is our own metasearch instance, so it does not
rate-limit a datacenter IP the way DuckDuckGo, Bing and Brave do -- which is the
failure the escalation below keeps working around. On hypercrawl-vm it returns a
`site:instagram.com` query in ~1s where the Brave fallback took ~30-50s.

Two wiring details that are easy to get wrong, both learned by getting them
wrong here:

- SearXNG is fetched with a plain `fetch()`, NOT the browser-through-proxy path
  the public engines use. The residential proxy cannot route a loopback address,
  and a browser wraps a JSON body in `<pre>` so the parse fails. A private node
  needs neither.
- Its JSON output is off by default; the instance must set `search.formats:
[html, json]`, and the escalation asks for `&format=json`.

- **SearXNG needs its own outbound proxies, and they are not HyperCrawl's.** It
  is a metasearch front end: it queries Brave, DuckDuckGo, Google CSE and
  Startpage *itself*, from the node's own IP. `HYPERCRAWL_PROXIES` configures
  HyperCrawl's browser fetches and never reaches those requests. On
  hypercrawl-vm 2026-09-14 that left every engine suspended at once --
  `[["brave","Suspended: too many requests"],["duckduckgo","CAPTCHA"],["google
  cse","Suspended: too many requests"],["startpage","Suspended: CAPTCHA"]]` --
  and `/search` answered with an empty result set that read as "no hits".
  `deploy/searxng/install.sh` now writes an `outgoing.proxies` pool into
  `settings.yml` from `HYPERCRAWL_SEARXNG_PROXIES`, else `HYPERCRAWL_PROXIES`,
  else `HYPERCRAWL_RESIDENTIAL_PROXY`, and **regenerates that block on every
  run** between markers. Re-run the installer after changing the pool; the old
  script only wrote `settings.yml` when absent, so a deployed node kept its
  proxy-less config forever. Measured on the VM: the same query went from 0
  results to 20 relevant ones. Proxy URLs carry credentials and live only in
  `settings.yml` (mode 600, owned by `searxng`) -- never echoed, never committed.

When `HYPERCRAWL_SEARXNG_URL` is unset, search skips SearXNG entirely and behaves
exactly as below — and on a datacenter host that is not a graceful degradation.
Every public engine blocks the Cloud Run egress range, so `/v1/search` walked
all three, found each one blocked, and answered **HTTP 500** for every query.
Configuring the node is what makes the endpoint work at all there, which also
means `findSocialProfiles` and any other search-backed caller depend on it.

The TMN deployment runs one on `neb-ops-gcp` (`10.202.0.2:8888`), published to
the VM's INTERNAL address only, so it is reachable over the VPC — the same
private path the LLM shim on `:8646` uses — and closed to the internet. Its
`settings.yml` sets `search.formats: [html, json]` and disables the limiter,
which is bot protection meant for a public instance and would otherwise
throttle our own caller for looking like automation.

## Search escalates, and will not pass off a non-answer as an empty result

`/v1/search` walks the engines rather than trusting one. Three things it refuses
to report as "no matches", each of which it used to:

- **A blocked engine.** `serpLooksBlocked` catches both shapes: a content-rich
  interstitial (Brave, Google) by marker, and a truncated error stub by size.
  DuckDuckGo fails the second way -- a 273-byte page with no chrome and no
  marker. The size floor is HTML-only, because a JSON provider's honest empty
  answer is `{"results":[]}`.
- **An engine that ignored `site:`.** Observed: Bing echoed the query in its
  title and returned ten organic results, none on the requested host, and a
  different unrelated set on each request through shared residential exits.
  `site:` is the one operator checkable from the results alone, so it is
  enforced; an engine that honours none of it is treated as unusable.
- **One engine's silence.** DuckDuckGo indexes `site:instagram.com` poorly and
  answers zero in ~2s; Brave returns twenty profiles for the same query. An
  empty result is only returned once EVERY engine agrees.
- **A result set that answers a different question.** The worst shape available,
  because it wears the costume of a real answer: on 2026-09-14 an
  "ATARC AI working group federal agency events" query returned ten well-formed
  organic rows about a *distance calculator*, and another returned
  Chinese-language pizza pages. Every row parsed cleanly, so `results.length > 0`
  read as success. `serpResultsOffTopic` rejects a set that shares no vocabulary
  with the query and the engine is treated as blocked. It is deliberately the
  weakest test that still catches this -- junk only when NOT ONE result carries
  ANY query term, across title, snippet and URL, and only for queries with three
  or more scoreable terms -- because a false positive here silently breaks
  working search, which is worse than the junk it prevents.

### A failure is never an empty list

`/v1/search` returns `{ query, provider, results }`, and when nothing could
answer it adds **`blocked: true` with `attempts` and a human-readable `error`**,
`results` being `[]`. That is the same shape `hypercrawl_search` documents on the
MCP side, so one contract describes both surfaces. An empty `results` *without*
`blocked` means the query genuinely had no hits. REST used to throw here, which
the façade rendered as a 500 carrying a prose string: callers could tell
something broke but not what, and nothing machine-readable distinguished "every
engine blocked" from "your query is bad".

### `provider` pins the engine; it does not merely reorder

Omit `provider` and search escalates across engines. **Pass one and that engine
is the only one tried.** It used to be just the head of the ladder, so a blocked
engine fell through and the response echoed whoever answered -- requests naming
`duckduckgo` and `searxng` both came back `"provider":"bing"`. A caller
comparing engines was silently measuring one engine, and a caller pinning our own
SearXNG node was silently back on a public one. The `provider` echoed now always
equals the one requested; a pinned engine that cannot answer is reported blocked.

Blocked HTML engines are also **retried from the next exit** before the ladder
moves on, which the MCP path always did and REST never did. This matters more
than it sounds: measured across the VM's four residential exits on 2026-09-14,
exactly one got through to Brave (`HTTP 200`) while the other three were
rate-limited, so a single-shot attempt had a one-in-four chance on an engine that
was in fact reachable. An honest zero is *not* retried -- the answer is the same
from every IP, and burning the pool to rediscover it is the cost the zero-hit
case exists to avoid.

Bing's `ck/a?u=a1<base64url>` click wrappers are unwrapped to their destination.
Returning them verbatim gave callers ten `bing.com` strings, so anything
filtering on the target host matched nothing.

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

| Plan                                                                                              | Covers                                                                                            | Status          | Blocked on                         |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------- | ---------------------------------- |
| [1 — Platform provider contract](docs/superpowers/plans/2026-08-07-platform-provider-contract.md) | Structured `PlatformProvider`, LinkedIn migration, native beehiiv + Reddit, `hypercrawl_platform` | **implemented** | —                                  |
| [5 — Ghost browser surface](docs/superpowers/plans/2026-08-07-ghost-browser-surface.md)           | Session handle + 15 browser tools, `analyze`/`quality`, auth + ops tools, response cache          | written         | nothing — DB-free                  |
| 2 — Run primitives                                                                                | Runs, schedules, datasets, webhooks                                                               | not written     | Postgres provisioned               |
| 3 — Identity isolation + account pool                                                             | WebRTC/WebGL spoofing, sticky proxies, `platform_accounts`                                        | not written     | accounts + residential IPs sourced |
| 4 — Medium/hard natives                                                                           | TikTok, X, Instagram, LinkedIn, Facebook                                                          | not written     | Plans 1 and 3                      |

Plans 1 and 5 are both database-free and mutually independent, so they can run in parallel.

### Platform providers (Plan 1, shipped)

`packages/platforms/` replaces the old `core/specialists.ts`, whose `fetch()` returned HTML — which
forced `rung-runners.ts` to set `data: html`, flattening structured records into prose. Providers now
return `records[]` (the product) plus an optional `html` rendering (the markdown path).

| Provider   | Engine                                                                                         | Capabilities                              | Short-circuits the ladder                      |
| ---------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------- |
| `linkedin` | Apify (`harvestapi~*`) until milestone 7                                                       | profile, company, posts                   | **yes** — the authwall defeats normal crawling |
| `beehiiv`  | **native** — public RSS at `<origin>/feed`                                                     | posts                                     | no                                             |
| `reddit`   | **native** — public `.json` on any listing                                                     | posts, search, comments                   | no                                             |
| `luma`     | **native** — public event metadata + authenticated owned guest export + published contact info | events, guests, **contact (new 2026-08)** | no                                             |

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

| `HYPERCRAWL_LLM_PROVIDER`     | Behavior                                                                                                  |
| ----------------------------- | --------------------------------------------------------------------------------------------------------- |
| unset / anything unrecognized | Anthropic (`ANTHROPIC_API_KEY`)                                                                           |
| `hermes`                      | Hermes only (`HERMES_LLM_URL`). A failure fails the tier.                                                 |
| `auto`                        | **Shim chain primary → local Claude Code CLI.** The full remote ladder lives inside the shim (see below). |

### Transport resilience

The Hermes HTTP transport retries **transient** failures (thrown fetch — DNS,
reset, timeout — plus `429` and `5xx`) with exponential backoff and jitter,
default 2 retries, and applies a per-attempt `AbortSignal.timeout` (default 60s)
because `fetch` has no timeout of its own.

It deliberately does **not** retry other `4xx`. A `401` from a bad bearer token
or a `400` from a malformed body will not fix itself; retrying would turn a
clear immediate error into a slow one _and_ delay the failover that should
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

### The vision rungs inherit the DOM tier's provider

`HYPERCRAWL_VISION_PROVIDER=hermes` backs BOTH deep rungs — the Computer-Use
vision loop (tier 5) and the Set-of-Mark rung (tier 4) — with the neb-llm shim,
the same backend `HYPERCRAWL_LLM_PROVIDER=hermes` already gives the DOM agent.
`HERMES_LLM_URL`, `HERMES_LLM_TOKEN` and `HERMES_LLM_MODEL` are shared with that
tier; nothing else is needed.

**When `HYPERCRAWL_VISION_PROVIDER` is unset, the vision rungs now follow
`HYPERCRAWL_LLM_PROVIDER`.** A deployment configured for Hermes gets Hermes
vision without naming it twice. That inheritance is the fix rather than a
convenience: before it, a service could run every cheap rung on the shim and
still fail `acquire()` at the vision rung with _"Could not resolve
authentication method"_, because that one tier read `ANTHROPIC_API_KEY`
directly and a host whose credential is a `CLAUDE_CODE_OAUTH_TOKEN` has no way
to satisfy it. The deepest rung was permanently dead on exactly the hosts the
shim exists for. Pin `HYPERCRAWL_VISION_PROVIDER=anthropic` to opt back out.

The shim already accepts the screenshot: `POST /llm/generate` takes an
`imageB64` field, writes the PNG to a server-side temp dir, and invokes the
Claude CLI with `cwd` set there and `--allowed-tools "Read(<dir>/**)"` — the
same path scoping the local-CLI transport uses, applied on the shim's side.

The screenshot→action protocol itself moved to
`vision-transport-protocol.ts`, shared by the local-CLI and Hermes transports,
so a third backend is a `generate` function and nothing else. The SoM rung
speaks a different Anthropic shape (regular `messages.create` with forced
`tool_choice`), so it gets its own small transport that asks for one JSON
object and fabricates the `tool_use` block `parseSomReply` already reads —
including that function's refusal to invent a `finish` from narration.

Two caveats carry over from the CLI transport, plus one of its own:

- **`maxUsd` never trips** — the shim is flat-rate and reports no token usage.
- **No retry on the HTTP call**, unlike the DOM tier's Hermes model. Every
  attempt re-uploads a full-page PNG and holds one of the shim's two
  concurrency slots for the length of a vision call, so a silent retry turns
  one slow rung into two and can starve the request that would have succeeded.
  The protocol's one reprompt on a malformed _reply_ still applies.

## Search at volume: proxy rotation

Search engines rate-limit by **exit IP**, not by query. From one address a run dies after
roughly fifteen queries, and it dies _quietly_: the interstitial Brave serves is ~73KB of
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
(`groups-RESIDENTIAL,session-7`) without core knowing any of them. A template _missing_
`{session}` expands to `[]` rather than N identical entries, which would look like a pool
while sharing one IP and burning it as a unit.

Retries cap at the pool size, and stay at 1 when no pool is configured, since same-IP
retries only waste time. Members rotate round-robin through the existing `ProxyPool`
circuit breaker, so an exit that starts failing is dropped and retried after a cooldown.

Measured on `site:instagram.com "<name>"` against a live engine: **0 results direct**
(captcha) vs **10/10 through a 12-exit US residential pool**. Note that residential
vendors commonly block `google.com` at CONNECT (Webshare returns 405), so pair the pool
with `provider: brave` or a self-hosted SearXNG rather than Google.

### Hosts the proxy refuses: the bypass list

Residential vendors keep their own blocklists, and a refused host is **not** a failing
exit — every exit refuses it identically, so rotation cannot help and the circuit breaker
walks the whole pool trying.

Measured against the deployed IPRoyal pool on 2026-09-14, all four exits:

```
> CONNECT www.sbir.gov:443 HTTP/1.1
< HTTP/1.1 403 Forbidden
* CONNECT tunnel failed, response 403
```

Chromium reports that as the opaque `net::ERR_TUNNEL_CONNECTION_FAILED`, which reads like
a network fault and sent a real investigation looking for a broken proxy. Meanwhile the
VM's own egress reached the same hosts perfectly well (`www.sbir.gov` 200,
`api.usaspending.gov` 200) — the proxy was the only thing in the way.

So government hosts are routed **direct**, and are never offered to the proxy at all:

```bash
HYPERCRAWL_PROXY_BYPASS=".gov,.mil"   # the default
HYPERCRAWL_PROXY_BYPASS=""            # disable: proxy everything, including .gov
HYPERCRAWL_PROXY_BYPASS=".gov,.mil,.example.internal"
```

Syntax is Chromium's proxy-bypass list: a leading dot is a domain-suffix match, so `.gov`
covers `sbir.gov` and `api.www.sbir.gov` alike. It is attached to the parsed proxy
(`proxy.bypass`, and `--proxy-bypass-list` on the Puppeteer backend), so **every** capture
path inherits it — including the drivable agent page, which opens a browser before it
knows which URL it will visit. A proxy is still resolved and passed, so guards that
require one are unaffected; Chromium simply does not tunnel these hosts.

Two related behaviours follow from the same list:

- The residential retry rung in `escalate.ts` is **skipped** for bypassed hosts. Retrying
  a host the vendor refuses costs ~20-30s and reports a failure against the exit, which
  takes the proxy down for the sites that genuinely need it.
- A refused tunnel **stops the acquire ladder immediately** with
  `blocked: true, reason: "proxy_tunnel_blocked: …"`, but only when no later rung could
  draw a different exit: the host is on the bypass list, or at most one exit is configured
  (a single `HYPERCRAWL_PROXY`, a one-member pool, or an explicit per-call proxy). There,
  climbing only re-collects the same error at rising cost, which is exactly how one
  `sbir.gov` acquire burned a whole slot budget before timing out. With a pool of two or
  more exits the ladder records the error and **keeps climbing**: each rung resolves its
  own proxy and round-robins the pool, so one dead or blacklisted exit is the failure the
  next draw and the circuit breaker route around. `classifyTunnelFailure(url)` in
  `proxy.ts` makes that call.

There is one caveat the bypass cannot fix: `api.www.sbir.gov` currently answers
`{"message":"Forbidden"}` (`x-amzn-errortype: ForbiddenException`) to **every** caller,
including SBIR's own documented examples and a plain residential connection. That is an
upstream SBIR API outage, not an egress problem. `www.sbir.gov` HTML and the USASpending
API both serve normally.

## Concurrency: the browser pool cap

Captures used to call `chromium.launch()` each for themselves, with nothing bounding how
many ran at once. Measured on `hypercrawl-vm` (e2-medium: 2 vCPU, 3.9 GB), each launch
costs **6 OS processes and ~460 MB RSS**:

| concurrent captures | processes | browser RSS | free memory after |
|---|---|---|---|
| 4  | 24 | ~1.7 GB | 2.17 GB |
| 10 | 60 | ~4.6 GB | 1.65 GB |

Past roughly a dozen in flight the box is out of memory, and the run fails in a
characteristic order: individual fetches time out, then a fetch of `example.com` dies with
`Connection closed` as Chromium is OOM-killed mid-handshake, then the server stops
answering at all. Nothing leaks — the teardown path was always correct — the machine was
simply asked to run more browsers than it can hold.

Every capture now takes a lease from a bounded pool:

```bash
HYPERCRAWL_BROWSER_MAX_CONCURRENCY=3   # default: CPU count, clamped to [2, 6]
HYPERCRAWL_BROWSER_MAX_USES=20         # retire a browser after N leases
HYPERCRAWL_BROWSER_REUSE=0             # launch per capture, still capped
```

Over the cap, callers **queue** rather than launch, and fail after
`queueTimeoutMs` (60s) with a named error rather than waiting forever — sustained overload
becomes a slow, attributable error instead of an outage. Browsers are reused between
captures and retired after `HYPERCRAWL_BROWSER_MAX_USES`, on any failed capture, or when
one disconnects; each capture still gets its **own context**, so reuse never shares
cookies, storage or proxy state between jobs.

The cap counts leases, not live browsers — gating on the total would deadlock as soon as
the idle set filled it — and a slot is claimed in the same synchronous turn as the
decision to admit, so a burst of simultaneous callers cannot slip past it.

Two backstops sit behind the cap in the systemd unit, for anything that bypasses it:
`MemoryHigh=2500M` / `MemoryMax=3G` with `OOMPolicy=stop` confine a blow-up to the
service's cgroup instead of taking SearXNG and sshd down with it, and `Restart=always`
(not `on-failure`) brings the service back however it died. Because the observed outage
left the process *running but unanswering* — a state `Restart=` cannot see — a
`hypercrawl-health.timer` probes `GET /health` every minute and restarts the service only when
it is truly **hung** — distinguishing that from merely *busy*. The earlier two-strikes rule
conflated the two: a long `crawl_site` (headful Chromium, up to the tool's 300s deadline) does
heavy synchronous work that starves this single-process server, so `/health` times out for the
whole crawl, and restarting on that killed every enterprise crawl at ~60s — the exact request
`tmn-email-agent`'s ICP verifier depends on. The tell is CPU: a healthy-but-idle server would
answer `/health` (its loop is free), so a `/health` timeout means the loop is blocked — if the
service is burning CPU it's a busy crawl (leave it), if CPU is flat nothing is progressing (a
hang, restart it). It restarts after two consecutive hung readings (~2 min, tracked in
`/run/hypercrawl-health.failcount`); a single `200` clears the count. So a genuine hang recovers
in ~2 min while no legitimate crawl is ever killed.
The probe unit loads the same `~/.config/hypercrawl/env` as the service, so it checks whatever
`HYPERCRAWL_HTTP_PORT` the server actually listens on (9967 when unset); a probe stuck on the
default port would restart-loop a healthy server.

## Browser sessions

Beyond one-shot acquisition, HyperCrawl exposes a **stateful browser surface**: 16
`hypercrawl_browser_*` MCP tools that drive a single live page across many calls, so an
agent can read a page, click into it, fill a form, and submit — each step landing on the
same tab. `hypercrawl_browser_open` returns a `sessionId` every other tool takes.

**`hypercrawl_browser_upload` attaches local files to a file input, and it is off by
default.** Point `selector` at the `<input type="file">` itself, never at the button
styled over it: the picker a button opens is a native OS dialog no automation can reach,
while a hidden input is still settable. It is the one browser action that reads the
host's filesystem and sends what it finds to whichever site the session is on, so an
unguarded version would be an arbitrary-file-read primitive with delivery included — an
agent could attach `~/.ssh/id_ed25519` to a form on a site it chose. Paths must therefore
be absolute and resolve inside `HYPERCRAWL_UPLOAD_ROOT`:

```
HYPERCRAWL_UPLOAD_ROOT=/var/lib/reddy2help-linkedin/uploads
```

Leaving it unset disables uploading, which is why shipping this arms nothing on an
existing deployment. Both the root and each path go through `realpath` before they are
compared, so a symlink inside the root pointing outside it is refused on where it lands;
the comparison is on path segments, so `/srv/uploads-secrets` does not pass for root
`/srv/uploads`. A rejected path returns the same message whether or not it exists, so the
guard cannot be used to probe the host's layout.

Sessions are a bounded resource: each pins a real Chromium context, so the server caps
concurrency (`HYPERCRAWL_MAX_SESSIONS`, default 4) and sweeps sessions idle past five
minutes. Close yours when done. An unknown `sessionId` is a loud error, never a silently
fresh page.

### Script in the page, off by default

`hypercrawl_browser_evaluate` runs JavaScript in the live session and returns its JSON
result. It exists because the fixed primitives cannot express everything: reading a field
`read_page` does not serialise, or applying a formatting command to one block of a
rich-text editor rather than the whole body.

It is registered only when `HYPERCRAWL_EVALUATE=1`. Fail-closed is deliberate and the
same call the upload root makes — script in an authenticated session reads anything the
page can read and acts as the signed-in user, and a version bump should not arm that on
deployments that never asked for it.

The capability itself is not new. `select` and `download` are both built on
`page.evaluate`; what was missing was a way for a caller to reach it.

A string script is evaluated as an **expression**, on Playwright and on Puppeteer alike, so
`(arg) => arg.x + 1` on its own evaluates to the function rather than calling it — and a
function is not serialisable, so the caller used to get `{ok: true}` carrying nothing. A
function-shaped script is now wrapped in a call with `arg` inlined, which makes the
documented parameter behave as the schema says. Plain expressions and IIFEs pass through
untouched.

The pattern that decides "function-shaped" is written to run in linear time. Two earlier
spellings let separate parts of it match the same run of characters: `[^)]*` read an
IIFE's `(()` as an empty parameter list and wrapped it in a second call, and `^\s*` beside
`\(\s*` made `"(" + " ".repeat(n)` backtrack across every split of that run — the
polynomial-regex class CodeQL flags. Leading space is trimmed before the test instead, and
the parameter list is `[^()]*`, which already covers whitespace. A test asserts a 60,000
character pathological script returns in well under a second.

`async` takes `\s*`, not `\s+`. `async(x) => x*2` is valid JS with no space before the
parens, and requiring one sent that spelling down the expression path — returning the
function object and handing the caller `{ok:true, text:"null"}`, the same silent false
success the wrapping exists to prevent. It does not widen the match: `asyncResults` and
`asyncthing.value` have no arrow and are still passed through untouched.

Alongside them: `hypercrawl_analyze` / `hypercrawl_quality` (page structure, and whether a
stored template's selectors still resolve against the live page — the signal a redesign
broke it), `hypercrawl_auth_save` / `_auth_list`, and `hypercrawl_metrics` / `_events` /
`_speed` / `_setup` for in-process observability. Tool reference and every env var:
`docs/USAGE.md`.

Two capabilities are wired only when the server is started via `hypercrawl serve` — the
auth pair and `hypercrawl_setup` — because their implementations live in the CLI package.
Unwired, they say so rather than returning an empty result that would read as "nothing
configured".

### Typing into a rich-text editor

`hypercrawl_browser_type` replaces a field's value in one shot by default, which is what
you want for ordinary inputs and for most editors. Pass `clear: false` to send real
keystrokes instead, appending rather than replacing: some editors respond to typing but
ignore a value replacement, and sometimes you mean to add to a field rather than reset it.

The driver has always supported both paths; the MCP schema did not expose the flag, so
keystroke mode was unreachable from an MCP client.

One thing to know when checking your work: `hypercrawl_browser_read_page` renders the page
as markdown, and **not every editable surface appears in it**. LinkedIn's article title is
one that does not, so a field can be set correctly while the markdown shows nothing.
Take a screenshot before concluding that typing failed.

## Deploy to GCP

To run the full engine (including authed cookie-pull scraping) on a dedicated GCE VM with Caddy
auto-TLS and a Firebase Auth token gate, use the idempotent provisioning scripts and operator
runbook in [`deploy/gcp/README.md`](deploy/gcp/README.md). Design:
[`docs/superpowers/specs/2026-05-29-hypercrawl-gcp-deploy-design.md`](docs/superpowers/specs/2026-05-29-hypercrawl-gcp-deploy-design.md).

## Fingerprint rotation

The stealth layer spoofs the WebDriver flag, plugins, a Chrome runtime, WebGL vendor/renderer,
canvas and audio noise, screen and device props, `navigator.platform`, notification permission, and
WebRTC — the usual headless tells. The values that identify the _device_ (GPU, screen, cores,
memory, platform, languages) come from a **sampled fingerprint profile**, not fixed constants, so
each browser context looks like a different machine.

Why it matters: a constant fingerprint across every context is itself a linkage signal — every
"distinct" session presents an identical device, so a defender can tie them together on the GPU
string alone. `applyStealth` draws a fresh profile from a small pool of realistic, internally
consistent desktop configs (a Win32 box never advertises an Apple GPU) per context. The profiles
live in `packages/core/src/fingerprint.ts`; add to the pool rather than widening any single field on
its own, so every combination stays plausible. Pinning one profile per pooled account (so an
account's device is stable across sessions) is the account-pool follow-up.

### Platform providers (Plan 1, shipped)

`packages/platforms/` replaces the old `core/specialists.ts`, whose `fetch()` returned HTML — which
forced `rung-runners.ts` to set `data: html`, flattening structured records into prose. Providers now
return `records[]` (the product) plus an optional `html` rendering (the markdown path).

| Provider    | Engine                                                                                                                                        | Capabilities                               | Short-circuits the ladder                           |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------------- |
| `linkedin`  | **native (Path B, new 2026-08)** — logged-in AccountPool browser capturing the Voyager API (tree-walk mappers); no Apify                      | profile, company, posts                    | **yes** — the authwall defeats _anonymous_ crawling |
| `beehiiv`   | **native** — public RSS at `<origin>/feed`                                                                                                    | posts                                      | no                                                  |
| `reddit`    | **native** — public `.json` on any listing; user `about.json` for profiles                                                                    | **profile (new)**, posts, search, comments | no                                                  |
| `luma`      | **native** — public event metadata + authenticated owned guest export + published contact info                                                | events, guests, **contact (new 2026-08)**  | no                                                  |
| `tiktok`    | **native (Path B)** — own browser + residential proxy; TikTok's JS signs `item_list`, we capture it                                           | profile, posts                             | **yes**                                             |
| `instagram` | **native (Path B, new 2026-08)** — embedded profile JSON in the rendered document (primary) + `web_profile_info` XHR interception (secondary) | profile, posts                             | **yes**                                             |
| `x`         | **native (Path B, new 2026-08)** — intercept the `UserTweets` / `UserByScreenName` GraphQL XHR; mappers tree-walk the nested timeline         | profile, posts                             | **yes**                                             |
| `facebook`  | **native (Path B, new 2026-08)** — capture the `/api/graphql/` feed pages (authed, AccountPool); mappers tree-walk story nodes                | profile, posts                             | **yes**                                             |

**Native social (Path B, no-KYC).** Bright Data KYC-gates social platforms, so TikTok, Instagram, and
X are served by HyperCrawl's OWN puppeteer-extra-stealth browser through a commodity **sticky
residential proxy** (`HYPERCRAWL_NATIVE_PROXY`): the platform's own JS establishes the session and
signs its requests, so no signer is reverse-engineered — we capture what the page fetches or embeds.
Two seams carry this: `ctx.browserCapture(url, marker)` returns the JSON body of the first matching
XHR (TikTok `item_list`, IG `web_profile_info`, X `UserTweets`), and `ctx.browserRenderHtml(url)`
returns the fully-rendered document so a provider can parse data EMBEDDED in a
`<script type="application/json">` blob — Instagram's robust primary path, since IG ships the profile

- first page of media inline even when the graphql XHR is IP-gated.

**Instagram web schema, verified live 2026-08-25.** A logged-out profile render no longer ships
`edge_followed_by`, `web_profile_info`, or `window._sharedData`. The current page embeds the user
under `xig_user_by_username`, nested 13 levels deep inside the `require`/`__bbox` bootstrap, with
FLAT counts (`follower_count`, `following_count`, `media_count`) instead of the legacy
`edge_*: {count}` graph. Two consequences are now handled: `findUserObject` walks to depth 24 (the
old cutoff of 12 stopped one level short of the data and silently returned no user), and `mapProfile`
reads the legacy edge first and falls back to the flat field, so both shapes map. Without this the
profile fetch returned null, the provider spent about 48s retrying the dead `web_profile_info` XHR,
and `/v1/instagram/discover` answered 500. Pinned by unit tests that reproduce the real nesting.

**Post count comes from the meta description, not the JSON.** IG sends
`all_media_count: null` in the embedded blob, so a logged-out render exposes the post count only in
`<meta property="og:description">` ("104M Followers, 96 Following, 4,889 Posts"). The provider now
returns the rendered HTML alongside the user object and backfills any count the JSON omitted from
that tag. It fills only what is MISSING: the meta figures are abbreviated ("104M") and so must never
displace the exact values the JSON carries.

**Pagination** rides a third seam, `ctx.browserCaptureAll(url, marker, maxPages)`, which keeps scrolling
and returns every matching XHR body rather than the first. TikTok and X use it to collect several
`item_list` / `UserTweets` pages, map each, dedupe by record id, and honor the caller's limit; a
single-page capture is the fallback. IG pagination is pending live confirmation of its graphql
connection shape (its first page via embedded HTML already works). Live smoke scripts for IG and X
(`scripts/instagram-capture-smoke.ts`, `scripts/x-capture-smoke.ts`) mirror the TikTok one and close
the live-verification gate once run against a residential proxy.

**Authenticated accounts (AccountPool).** Live verification against a residential proxy settled which
platforms need a login: TikTok extracts fine anonymously (16 real posts), but **Instagram and X
login-wall an anonymous browser** — IG redirects to `accounts/login` with no profile JSON on the page,
and X renders the profile shell but never fires the `UserTweets` XHR. So those platforms route through
the **AccountPool** when a database is configured: an account-aware capture layer selects the
least-recently-used healthy pooled account for the URL's platform, opens the stealth browser seeded
with that account's encrypted `storageState` and pinned to its sticky residential exit, runs the
capture, then writes the health transition back (ok → healthy; empty → cooling; challenge → banned).
With no account (or no DB) it falls through to the anonymous capture, so nothing regresses. **Enrolling accounts.** The pool is stocked with `hypercrawl account add --platform <ig|x|facebook|tiktok|linkedin> --label <name> [--proxy <sticky-residential-url>]` (CLI) or the `hypercrawl_account_save` MCP tool — it captures a logged-in session the same way `auth save` does (the Chrome Collector extension, or `--from-browser <name>` to read a profile's cookie DB) and writes it to `platform_accounts` via `AccountStore.put`, pinned to the account's sticky exit. This is distinct from `auth save`, which stores a session _per domain_ for the generic authenticated crawl; the pool is _per platform_ with labelled, health-tracked accounts. Accounts enroll as `healthy` (a captured live login is the verification, and the pool excludes `unverified` from selection). Inspect the pool with `hypercrawl account list` / `hypercrawl_account_list`, and retire a burned account with `hypercrawl account remove --platform <p> --label <name>`. `hypercrawl account verify --platform <p> --label <name>` (or `hypercrawl_account_verify`) drives the account's saved session to a canonical profile and checks the native engine actually extracts data — marking it `healthy` if the session authenticates, `cooling` if it's expired or login-walled — so a dead login is caught at enrollment rather than on first real traffic. Selection + health policy is pure and unit-tested; the browser glue is smoke-only. TikTok stays on the anonymous path. `scripts/account-capture-smoke.ts <url>`
drives the whole authenticated chain end-to-end against a saved account (needs `DATABASE_URL` +
`SESSION_ENC_KEY`) — the tool that closes the IG/X/FB live-verification gate once an account exists.

**No Apify — native only.** The strangler is complete: every platform runs on its own native engine and
the Apify bridge has been removed entirely (no `bridge.ts`, no `apifyToken` seam, no actor calls). A
native provider returns its records or `null` — there is no third-party fallback. For the login-walled
platforms (IG/X/FB/LinkedIn) that means a pooled account is _required_: enroll one with `account add`
(see below) and native authenticates; without one, those four return nothing rather than falling back to
a paid service. TikTok/Reddit/beehiiv/luma need no account. `parity.ts` (`compareParity`) remains as a
pure, unit-tested way to score one result set against another (e.g. native against a saved golden), but
it no longer gates an Apify cutover — there is nothing left to cut.

The pure mappers (URL classify,
shape normalization, tree-walk) are golden-fixture unit-tested; the live browser capture is smoke-only
(needs a residential IP). IG normalizes both of its observed node shapes (classic `edge_*` and the
newer `xdt` REST-in-graphql); X's mappers walk the tree structurally to survive timeline-shape churn.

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

## REST façade + per-request tenancy

Non-MCP callers (NEBOS, Trigger.dev, scripts) can drive HyperCrawl over plain HTTP at `/v1/*`,
served alongside the MCP endpoint by `hypercrawl serve --transport http`:

```
POST /v1/crawl    { url, format? }        -> { url, markdown | html }
POST /v1/acquire  { url, intent? }        -> { data | markdown, via, costUsd, blocked }
POST /v1/search   { query, provider? }    -> { results }
POST /v1/instagram/discover
                  { referenceUrl, searchTerms?, limit? }
                                          -> { profile, candidates }
GET  /v1/health                           -> { ok: true }
GET  /v1/openapi.json                     -> the OpenAPI 3.1 document
```

`/v1/instagram/discover` returns a **shape**, not a page. It exists as its own route rather than an
`acquire` intent because the caller (EngageMate onboarding) scores the result on named fields, and
the generic ladder would hand it a markdown blob. It drives the Instagram provider, which
short-circuits to HyperCrawl's own browser through a residential proxy because Instagram authwalls
the cheap fetch tiers.

Two details worth knowing before consuming it. The profile carries **both spellings** of its counts
(`followerCount` and `followersCount`/`followers`, likewise for posts): the provider's mapper emits
the singular form and the known consumer scores on the plural, and a mismatch is neither a type
error nor a runtime error — every account simply scores as having zero followers and is rejected as
`fewer_than_500_followers`. And `candidates` is currently always `[]`: the provider exposes
`profile` and `posts` but no Instagram _search_, and a scored candidate needs a full profile fetch
each, so an empty list is the honest answer rather than a wrong one. Callers handle empty; they
cannot handle fabricated.

The route is scoped as `instagram`, separately from `crawl`, so a key allowed to fetch pages cannot
by itself spend residential-proxy budget.

**Auth is per-request, by API key.** The bearer key resolves to a tenant, and the operation runs
under _that_ tenant — so the same handlers serve many tenants from one process. This closes the old
`TODO P1`: tenant was a process-wide constant; it is now a live per-request value carried in an
`AsyncLocalStorage` and read through `deps.tenantId`. Resolution **fails closed** — an absent or
unknown key on an authed route is `401`, never a fallback tenant. Only the API key's sha256 hash is
stored; the raw key is shown once at creation.

```bash
# mint a key (needs DATABASE_URL — the api_keys table lives in Postgres)
hypercrawl apikey create --tenant acme --user user-acme --name nebos
hypercrawl apikey list   --tenant acme
hypercrawl apikey revoke <id> --tenant acme

# call the façade
curl -sS -H "Authorization: Bearer hc_..." -H "content-type: application/json" \
  -d '{"url":"https://example.com/"}' https://<host>/v1/crawl
```

### CLI errors: ours render verbatim, everything else stays redacted

`hypercrawl --help` used to print `hypercrawl: TypeError: command failed` and
exit non-zero. `help` was not a declared option and `node:util`'s `parseArgs` is
strict by default, so **every** invocation carrying an unrecognised flag threw
`TypeError[ERR_PARSE_ARGS_UNKNOWN_OPTION]` before any command ran -- and the
top-level handler collapsed it, along with every other error, to "command
failed". A mis-typed flag was indistinguishable from a crash, for every
subcommand at once.

Parsing now lives in `packages/cli/src/args.ts` so it is unit-testable without
executing a command, and the redaction rule is by **provenance, not content**:

- An `OperatorError` -- a message this codebase wrote for a person to read --
  renders verbatim. Its `name` is ignored, so a forged one cannot smuggle text
  into the output.
- Anything else still collapses to `hypercrawl: Error: command failed`. That
  redaction is deliberate (CodeQL baseline, #122): errors on this path routinely
  carry a DSN, a bearer token, or a proxy URL with credentials.
- **`HYPERCRAWL_DEBUG_ERRORS=1` prints the underlying error and stack.** It was
  documented before it existed; it is implemented now.

An unknown option is reported by NAME only: `hypercrawl --token=sk-live-...` is a
plausible typo, and node's own message quotes the whole token, which would print
a credential to stderr and into any captured log.

### Node 22 or newer

`better-sqlite3` carries the registry, and 11.x does not compile against Node 26: V8
removed the deprecated APIs it uses, so `npm rebuild` fails with

```
make: *** [Release/obj.target/better_sqlite3/src/better_sqlite3.o] Error 1
```

13.x builds there. It needs Node 22 or newer, which is what `engines` now says in the
root and in `hypercrawl-mcp`; both understated the real floor before.

CI pins Node 22, so this only ever showed up on a developer machine running something
newer, as a single failing registry test that looked like a code fault and was not one.

### CI

`.github/workflows/ci.yml` typechecks and runs the full vitest suite on every PR and every push to
`main`. Until it was added, `codeql.yml` was the only workflow, so none of the 1,435 tests ran in CI
and the suite's state depended on whoever last ran it locally.

It pins **Node 22** deliberately. `better-sqlite3` ships a prebuilt binary for `NODE_MODULE_VERSION`
127; on Node 26 (ABI 147) the `importLegacy` test in `packages/registry` fails with a module-version
mismatch that looks like a code defect but is only ABI skew. If you hit that locally, you are on a
newer Node than the prebuild, not looking at a bug.

### This repo builds with npm

`package-lock.json` is the lockfile. The Dockerfile copies only `package.json` and
`package-lock.json` and runs `npm ci`, so nothing else is consulted at build time. Running `pnpm`
(or an `npx` that resolves through pnpm) drops a `pnpm-lock.yaml` that is inert but misleading —
it is gitignored for that reason. If you see one locally, delete it rather than committing it.

`.claude/.evidence-reads` is the same shape of problem and is now ignored for the same reason.
An agent writes it each run to note which files it read; it is regenerated every session and
means nothing to anyone else. It reached three separate branches on three separate occasions
and had to be pulled back out of each, because nothing stopped it — a file that is untracked but
not ignored shows up in `git status` on every branch and gets swept into the next `git add -A`.

### The HTTP MCP transport builds a server per request

`serve --transport http` creates one `McpServer` for the process, and the stdio transport connects to
it exactly once, which is correct. The HTTP handler must NOT reuse it: the SDK's `Protocol` permits a
single transport per instance, so connecting a fresh transport to the shared server threw on every
request after the first that a container instance served:

```
-32603 Already connected to a transport. Call close() before connecting to a new
       transport, or use a separate Protocol instance per connection.
```

The first request on a cold instance succeeded, so a single smoke test looked green and the failure
only surfaced once a second caller arrived, when NEBOS became the second consumer. The handler now
builds a server per request, registers cleanup before dispatch, and closes the server with its
transport. A focused regression sends two sequential requests and proves they receive separate
Protocol instances.

### Calling the MCP surface as a service (`HYPERCRAWL_MCP_TOKEN`)

The MCP endpoint is the catch-all behind `withFirebaseAuth`, and a Firebase ID token is minted from an
interactive email/password sign-in — the wrong shape for a service caller like NebOS. Set
`HYPERCRAWL_MCP_TOKEN` and that value is accepted on `Authorization: Bearer` as a shared service
credential, compared with `timingSafeEqual`, attributed to uid `svc:shared-token`. Firebase remains the
fallback, so `hypercrawl auth token` and human callers are unaffected. Unset or empty disables the
branch — it can never turn an absent bearer into a valid credential.

**Why a second header is not needed.** On Cloud Run the two gates would otherwise both want
`Authorization`: IAM wants a Google-signed OIDC ID token, the app wants its own. Cloud Run publishes
`X-Serverless-Authorization` for exactly this, and when both are present only that header is checked for
IAM. Verified against the live service — an OIDC token on the side channel with a sentinel string on
`Authorization` returns the app's own JSON-RPC `unauthorized`, proving `Authorization` reaches the
container unmodified:

```
X-Serverless-Authorization: Bearer <OIDC>   ->  satisfies Cloud Run IAM
Authorization:              Bearer <token>  ->  reaches this app untouched
```

Use a secret distinct from `HYPERCRAWL_REST_TOKEN`: that one gates only `POST /crawl` and `POST /apply`
for the apply driver, and sharing one value would make a single credential grant both the legacy shims
and the whole MCP tool surface.

**`/crawl` and `/apply` now fail closed.** They were guarded by `if (restToken)`, so an unset or empty
`HYPERCRAWL_REST_TOKEN` left both routes open to anything that could reach the process — the inverse of
the guard's intent. With no token configured they are now loopback-only, matching how the
`HYPERCRAWL_AUTH_DISABLED` bypass behaves.

`HYPERCRAWL_AUTH_DISABLED=1` skips auth for local dev — and it is **enforced to loopback peers**: a
request from a non-loopback address still requires a key even when the flag is set, so flipping it on a
public bind cannot open the surface. That enforcement lives in `withFirebaseAuth`
(`packages/cli/src/auth-gate.ts`) and is checked per request, not at bind time, so a container that must
listen on `0.0.0.0` (Cloud Run) still starts and still refuses remote callers. A peer whose address
cannot be read counts as remote.

This sentence described the intended behaviour long before anything implemented it. Until then the flag
served **every** caller unguarded, and it is set on the `hypercrawl` Cloud Run service in
`teamnebula-ai` (`ingress: all`), where only a Cloud Run IAM binding limited to HyperScale's runtime
service account stood between the internet and an unauthenticated browser API holding `DATABASE_URL`
and `SESSION_ENC_KEY`. If you deploy with this flag set, the loopback rule is now the backstop — but the
flag still has no business being set outside local dev. Runs/datasets endpoints are additive once the run-primitives work
lands; the MCP HTTP transport keeps its Firebase gate and its process-default tenant unchanged.

The edge is hardened against unauthenticated abuse: request bodies are **capped at 1 MiB and rejected
(413) before the auth check** (so no key is needed to exhaust memory), API keys carry **per-route
permission scopes** (an empty permission list = full access; a scoped key is limited to its listed
routes, `403` otherwise), an authed route with **no key store configured returns `503`** (not a
misleading `401`/`500`), and the `500` path returns a generic message (internals are logged, never
returned). The API-key `last_used` stamp is fire-and-forget, off the hot auth path.

## Crawl politeness

A site crawl (`hypercrawl_crawl_site`, `hypercrawl_map`) used to pace itself only by a
concurrency cap and a page budget — no delay between requests to the same host. A per-host
throttle now spaces same-host requests, so a crawl never hammers one target regardless of wave
concurrency: concurrent wave members for a host queue into separate time slots, and jitter keeps
the cadence from looking mechanical.

Politeness is **opt-in** — the crawl library never injects per-request latency by default (that
would slow every caller, including the async run executor). Turn it on in the deployment:

```bash
HYPERCRAWL_CRAWL_DELAY_MS=250    # min ms between requests to a host (0/unset = off)
HYPERCRAWL_CRAWL_JITTER_MS=250   # extra random spacing; defaults to the delay (so 250–500ms)
```

The primitive is `HostThrottle` in `packages/core/src/throttle.ts` (per-host, concurrency-safe,
injectable clock). Honoring a robots `Crawl-delay` directive is a follow-up — `parseRobots` still
ignores that field.

## CAPTCHA as an escalation rung

The escalation waterfall is `specialist → direct → captcha → residential → unblocker`. When the
direct fetch is blocked **and** the page
carries a solvable captcha widget (reCAPTCHA v2/v3, hCaptcha, Turnstile — detected by
`detectCaptcha`), the page is re-fetched with solving enabled on the _current_ IP before any
residential bandwidth is spent. Rotating the exit does not clear a captcha widget, so solving first
is both cheaper and more likely to work.

The rung is gated on a solver being configured — set `HYPERCRAWL_CAPTCHA_API_KEY` (CapSolver). With
no key the rung stays absent and the waterfall is unchanged, so the paid solver never fires by
accident, and never on a plain IP-reputation or JS-challenge block (only on a real captcha widget).
Previously the CapSolver adapter was reachable only from the autonomous agent; it is now an
automatic step in the fetch path.

The same waterfall handles browser navigation failures. If the direct browser times out or rejects
the navigation, HyperCrawl tries the configured residential route and then the managed unblocker.
If no fallback returns HTML, the caller receives the underlying navigation error. This keeps a
single bad route from failing a crawl before its configured recovery tiers can run.
The CLI supplies its session-aware renderer through `renderHtml`, inside this pipeline.
The `fetchHtml` dependency override replaces the entire pipeline and is reserved for callers
that supply their own recovery or tests.

### Tier 2: the managed unblocker

The `unblocker` rung is a provider-agnostic managed web unblocker (`core/src/unblocker.ts`),
configured by env and inert without a key:

```bash
HYPERCRAWL_UNBLOCKER_PROVIDER=brightdata   # scrapingbee (default) | brightdata | oxylabs | generic
HYPERCRAWL_UNBLOCKER_API_KEY=<token>
HYPERCRAWL_UNBLOCKER_ZONE=hypercrawl_unlocker   # REQUIRED for brightdata (its /request API is zone-scoped)
# HYPERCRAWL_UNBLOCKER_ENDPOINT=...             # optional override; required for the generic template
```

Bright Data's Web Unlocker is `POST /request { zone, url, format:"raw" }` with a Bearer token; the
`zone` is mandatory, so the tier stays inert until it is set (no unscoped request is ever fired).
Verified live against a Cloudflare-protected fortress (g2.com returned full content, no challenge).
LinkedIn is intentionally NOT served here — Bright Data gates it. It runs on its own native Voyager
capture through a logged-in AccountPool account instead (see the platform-providers section).

## Embedding in a host application's database

Every HyperCrawl table lives in a Postgres schema named `hypercrawl`, not in `public`. Point
`DATABASE_URL` at a database you already run, and HyperCrawl keeps its nine tables to itself.

EngageMate is the first consumer to do this. It runs HyperCrawl as part of the application rather
than as a service on the far side of the network, so both share one Neon database.

The schema is load-bearing, not tidiness. HyperCrawl names four of its tables `users`, `sessions`,
`api_keys` and `tenants`, which any host application is likely to have taken. Migrations 0000
through 0003 create tables with `CREATE TABLE IF NOT EXISTS`, so a collision raises no error. The
migration would skip the create, and HyperCrawl would then read and write the host's table. You
would find out from corrupted data, not from a failed deploy.

Two changes protect that boundary:

**Migration 0004 moves tables only in databases HyperCrawl owns.** It checks for
`public.registry_entries` and `public.capability_memory`, two names no host application shares,
and moves the nine tables only when it finds both. In a host database the check fails and the
migration leaves `public` alone. It uses `ALTER TABLE ... SET SCHEMA`, which carries rows, indexes,
constraints and policies across, so hypercrawl-prod keeps its data.

**The RLS bootstrap grants against `hypercrawl`.** These grants used to target `public`, which was
safe while HyperCrawl owned its database. Inside a host database, `GRANT ... ON ALL TABLES IN
SCHEMA public` would give `hypercrawl_service` and `hypercrawl_app` full read and write on every
table the host owns, and the `ALTER DEFAULT PRIVILEGES` beside it would extend that to every table
the host creates later. Keep these statements schema-qualified when you edit them.

Order matters, as before:

```bash
export DATABASE_URL='postgresql://.../host_db'
npm run db:migrate        # creates the schema and the tables inside it
npm run db:rls-bootstrap  # roles, grants, current_tenant_id(), column revokes
```
