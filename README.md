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

## Which model drives the agent

`HYPERCRAWL_LLM_PROVIDER` picks it: `anthropic` (default), or `hermes`/`auto` when
`HERMES_LLM_URL` is set. Hermes has no native tool-calling, so the multi-turn loop is emulated
with a ReAct-over-text shim (see `model-hermes.ts`).

**Two Hermes HTTP shapes exist, and the wrong one fails silently.** `HERMES_LLM_API=openai`
targets `POST /v1/chat/completions`; anything else keeps Hermes's native `POST /llm/generate`.
R2H OS serves its Hermes through the OpenAI-compatible API *only* — `/llm/generate` there is a
404. The transport used to read the body whatever the status and return `""` when it found no
text, so that 404, a 401 from a stale token, and a genuinely empty completion were the same
event: an empty string, an unparseable action, and a run that stopped with no reason. A non-2xx
now throws with the status and a slice of the body, and a 404 on the native shape says to try
`HERMES_LLM_API=openai`.

**The CLI used to ignore all of this.** `agentCmd` constructed an Anthropic model directly
instead of calling `resolveAgentModel`, so `HYPERCRAWL_LLM_PROVIDER=hermes` was honoured by the
MCP server and silently dropped by `hypercrawl agent` — the CLI went to Anthropic whatever the
config said, and with no key that is an error on the first step. Both paths go through the seam
now, and `--model` overrides the provider's default on either.

Toolgen (`hypercrawl generate`) goes through the same seam and the same `HERMES_LLM_API`
switch. `generateCmd` had the identical bypass the agent did — it built an Anthropic client
directly, so a Hermes-configured project was told to set `ANTHROPIC_API_KEY`, advice that was
wrong for its own configuration.

**The vision driver runs on Hermes too.** Anthropic's Computer Use beta is a proprietary tool
protocol — tool type `computer_20250124`, a beta header, and only the Claude models that support
it — so it could not simply be repointed. `vision-loop-hermes.ts` is a second loop instead:
screenshot in, one JSON action out, dispatched through the *same* `VisionDriver` and the same
`openVisionPage` viewport pin the Anthropic loop uses. Only the prompt, the parser and the loop
are new.

`HYPERCRAWL_LLM_PROVIDER=hermes` with `HERMES_LLM_URL` routes `driver: "vision"` to it. Anyone
with an Anthropic key keeps Computer Use, unchanged.

The action vocabulary is seven verbs — click, double_click, type, key, scroll, wait, done —
against Computer Use's dozen. A small model asked for the wider surface picks wrong verbs, and
nothing omitted is needed to fill in a form and submit it. `done` is the only terminator, for the
same reason the DOM shim needs `finish`: without one the loop spins to `max_steps` and returns
nothing.

**Measured before it was written**, against r2h-hermes at 1280x900 on a real page: asked for the
centre of elements named by their visible text, 5 of 6 landed inside the target's bounding box,
median error 6px, stable to ±1–2px across repeats. The one miss was a visually-hidden skip-link at
`x=-9909`, which was not on screen to point at. Asked for a next *action* given a goal, it chose
the right verb and a usable coordinate on all four goals tried, including `done` when told there
was nothing left to do.

**Measured after**, end to end with no Anthropic credential present: given "navigate to the
Contact page", it clicked the nav link, re-screenshotted, recognised it had arrived and stopped —
2 steps, `finalUrl` the contact page. Given "click the Your name field and type Priya Sharma", it
clicked the field, typed, and stopped; reading the DOM back afterwards showed
`{"name":"name","value":"Priya Sharma"}`. That last check matters more than the transcript: a
vision driver that types into nothing looks successful in a transcript and did nothing.

**Quality suite, scored against the live DOM rather than the transcript** (two runs each):

| tier | result |
|---|---|
| simple static pages | 5/6 |
| dense public pages (Wikipedia) | 4/4 |
| Facebook, authenticated | 2/2 |
| LinkedIn, authenticated | 0/4 |

The one simple-tier miss is goal ambiguity rather than a defect: "open any blog article" sometimes
loops instead of picking one. Name the target and it passes.

`actionSettleMs` (default 700ms) is the other half of the same problem: without it the model
photographs the page mid-response and concludes its action did nothing. On LinkedIn that produced
five consecutive clicks on "Start a post", every one on target, because each screenshot was taken
before the composer could animate in — and the repeated clicks then toggled the dialog open and
shut. The loop also tells the model outright when it has repeated an action twice with no visible
change, because a model that cannot tell it is looping will keep looping.

Facebook needs `settleMs: 40000`. Its headless splash runs about thirty-five seconds while the DOM
already holds a feed and a composer, so with the 2s default the model reads the splash, answers
`wait`, and spends its whole budget watching a logo.

The LinkedIn column is not a vision failure, and finding that out took three rounds. First the
cookie jar was corrupt (see `browser-cookies.ts`), which made LinkedIn serve an empty document
that read as bot detection. Then the driver's 30s navigation default timed out on a heavy
authenticated SPA. With both fixed, LinkedIn authenticated once and then began refusing a
well-formed, unexpired `li_at` — first redirecting to `/login/`, then serving its "Welcome back"
re-authentication wall, which names the account and asks for the password again. Re-capturing from
the browser returns a byte-identical cookie, so the invalidation is server-side and a fresh capture
cannot lift it: somebody has to log in again in a real browser first. The model's own reports were accurate throughout:
"page is blank and likely still loading" when the DOM had 3 nodes, and "Start a post is not
available on the LinkedIn login page" when it had been logged out. **Treat LinkedIn as unavailable
to this driver, for reasons above the driver.**

This is not a claim of parity with Computer Use. Those pages are simple and static; a virtualised,
overlay-heavy application UI is a harder visual problem, and the Anthropic loop remains the
stronger driver where a key exists. `usdSpent` is always 0 on the Hermes path, so `maxUsd` cannot
end a run — `maxSteps` and the wall clock are what bound it.

## Deploy to GCP

To run the full engine (including authed cookie-pull scraping) on a dedicated GCE VM with Caddy
auto-TLS and a Firebase Auth token gate, use the idempotent provisioning scripts and operator
runbook in [`deploy/gcp/README.md`](deploy/gcp/README.md). Design:
[`docs/superpowers/specs/2026-05-29-hypercrawl-gcp-deploy-design.md`](docs/superpowers/specs/2026-05-29-hypercrawl-gcp-deploy-design.md).
