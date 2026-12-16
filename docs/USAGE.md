# HyperCrawl Usage

## Setup
    npm install
    npx playwright install chromium
    # Only for the model-backed paths (`generate`, `agent`, the agent rungs); see "Model-backed paths" below
    export HYPERCRAWL_LLM=1
    export ANTHROPIC_API_KEY=sk-...

## CLI
    npx tsx packages/cli/src/index.ts doctor
    npx tsx packages/cli/src/index.ts crawl https://example.com
    npx tsx packages/cli/src/index.ts crawl https://example.com --format html
    npx tsx packages/cli/src/index.ts generate https://example.com
    npx tsx packages/cli/src/index.ts tools
    npx tsx packages/cli/src/index.ts tools --domain example.com
    npx tsx packages/cli/src/index.ts extract https://example.com --domain example.com --tool example_titles
    npx tsx packages/cli/src/index.ts cookies sync github.com   # requires Collector loaded in Chrome
    npx tsx packages/cli/src/index.ts auth save linkedin.com     # capture a logged-in session (per domain)
    npx tsx packages/cli/src/index.ts account add --platform instagram --label burner-1 --proxy http://user:pass@geo.iproyal.com:12321
    npx tsx packages/cli/src/index.ts account verify --platform instagram --label burner-1   # live-probe the session
    npx tsx packages/cli/src/index.ts account list
    npx tsx packages/cli/src/index.ts account remove --platform instagram --label burner-1
    npx tsx packages/cli/src/index.ts import ~/.hypercrawl/registry.db
    npx tsx packages/cli/src/index.ts serve                              # stdio MCP + bridge
    npx tsx packages/cli/src/index.ts serve --transport http             # HTTP MCP on 127.0.0.1:9967/mcp + bridge
    npx tsx packages/cli/src/index.ts serve --transport http --http-host 0.0.0.0 --http-port 9967

## Register with Claude Code (local, stdio)
Add to your MCP config:
    { "command": "npx", "args": ["tsx", "<repo>/packages/cli/src/index.ts", "serve"] }

## Wire openclaw / remote agents (HTTP)
Point an HTTP MCP client at `http://<host>:9967/mcp`. Loopback by default; set `HYPERCRAWL_HTTP_HOST=0.0.0.0` to listen on the Tailscale interface.

## MCP tools and toolsets

The server lists a small default surface. `HYPERCRAWL_TOOLSETS` (comma-separated toolset
names or exact tool names) adds more; `HYPERCRAWL_TOOLSETS=all` lists every tool, including
every name from earlier releases. Unknown names are ignored with a warning on stderr.

Default (`verbs`: 8 verbs plus `hypercrawl_linkedin_read`):

| Tool | Actions | Routes to |
| --- | --- | --- |
| `hypercrawl_read` | `mode=page` (default; `public=true` for an anonymous bounded GET), `site` (`track=true` diffs against the last crawl) | `_crawl`, `_crawl_public`, `_crawl_site` (intent markdown) |
| `hypercrawl_data` | `get` (default), `acquire`, `extract`, `generate` (`public=true`), `inspect`, `quality`, `platform`, `site` | `_data`, `_acquire`, `_extract`, `_generate` / `_generate_public`, `_analyze`, `_quality`, `_platform`, `_crawl_site` (intent data) |
| `hypercrawl_act` | `navigate`, `click`, `type`, `select`, `scroll`, `key`, `upload`, `download`, `screenshot`, `snapshot`, `tab_open`, `tab_close` (and `evaluate` with `HYPERCRAWL_EVALUATE=1`), `agent`, `apply`, `script` | `_browser_*` (`snapshot` = `_browser_read_page`), `_agent`, `_apply`, `_script_run` |
| `hypercrawl_find` | `search` (default), `map`, `platform` (capability search; `query` becomes `input.q`) | `_search`, `_map`, `_platform` |
| `hypercrawl_session` | `list`, `save`, `delete` (`kind=login\|account\|browser`; `label` implies account), `check`, `login_start`, `login_status`, `verify`, `open`, `close`, `tabs` | `_auth_*`, `_cookie_sync`, `_account_*`, `_browser_open` / `_close` / `_list` / `_tab_list` |
| `hypercrawl_watch` | `create`, `list`, `get`, `enable`, `disable`, `delete` (`type=schedule\|webhook\|track`, implied by the id given) | `_schedule_*`, `_webhook_*`, `_track_*` |
| `hypercrawl_runs` | `start`, `get`, `list`, `dataset` (when runs are enabled) | `_run`, `_run_get`, `_run_list`, `_dataset_get` |
| `hypercrawl_status` | `server` (default), `setup`, `metrics`, `events`, `speed`, `scripts`, `tools`, `tool` (state reads only; the bridge treats `hypercrawl_status` as stateless) | `_status`, `_setup`, `_metrics`, `_events`, `_speed`, `_script_list`, `_tools`, `_tool_get` |
| `hypercrawl_linkedin_read` | | kept by name and not routed from any verb: the Collector gateway intercepts only this name (reads through your Chrome, approved URLs only) |

A verb adds no capability of its own. It picks the routed tool from `action` (or `mode`),
drops the verb-only keys (`action`, `mode`, `kind`, `type`), and calls that tool, whose own
schema validates the arguments. So the routed tool's egress checks, limits and API-key scope
apply, and **the result is the routed tool's result**. A key the verb does not declare is
refused, not dropped: the call returns `isError` with a JSON body
`{code: "UNKNOWN_ARGUMENTS", retryable: false, error, tool, unknown, valid}` naming the unknown
keys and listing the verb's valid ones, and nothing runs. The one undeclared key accepted is
`read`'s `budgetMs` (the page deadline; see [error codes](error-codes.md)). Legacy tool names
and the `core` facades still ignore undeclared keys. Main inputs and what comes back:

| Verb | Main inputs | Returns |
| --- | --- | --- |
| `read` | `url`; page: `format`, `waitUntil`, `actions`, `includeData`, `fetchFirst`; site: `maxPages`, `maxDepth`, `includePaths`, `excludePaths`, `respectRobots`, `concurrency`, `fetchMode`, `previousHashes`, `track`, `trackAs` | page: markdown (`_meta.via` says whether a plain fetch or a browser served it); site: `{pages, count, stoppedReason, removed?, tracking?}` |
| `data` | `url`, `needle`, `learn`; acquire: `maxUsd`, `maxSlotSeconds`; extract: `domain`, `tool`; platform: `platform`, `capability`, `input`, `limit` | get: `{source, data?, embedded?, markdown?, learned?}`; acquire: `{data?, markdown?, tier, costUsd, slotSeconds, blocked, reason?, via, confidence?, attempts}`; platform: `{kind, records[], costUsd, engine}` |
| `act` | `sessionId` for browser steps (`ref` or `selector`, `text`, `value`, `key`, ...); agent: `url`, `goal`, `driver`, `allowDomains`, `maxSteps`, `maxUsd`; apply: `url`, `profile`; script: `scriptId`, `inputs`, `author`; commits: `confirm`, `idempotencyKey` | the step's result; `snapshot` lists elements with stable `ref`s; `screenshot` is an image; script: see [Action scripts](actions.md) |
| `find` | search: `query`, `provider`, `maxResults`, `scrape`; map: `url` and the site keys; platform: `platform`, `query` or `input` | search: `{results, count}`, plus `{blocked, attempts, error}` when the engine served a challenge; map: `{urls, count, stoppedReason}` |
| `session` | `kind`, `domain`, `platform`, `label`, `proxy`, `loginId`; open: `url`, `authDomain`, `storageState`, `headless` | open: `{sessionId, url, auth}`; check: source and count (never cookie values); login_start: a private `liveUrl` |
| `watch` | `type`; schedule: `cron`, `kind`, `input`, `timezone`; webhook: `url`, `event`, `secret`; track: `stream`; ids `scheduleId`, `webhookId` | the created or listed records |
| `runs` | `start`: run kind and input; `get` / `dataset`: run id | run state, then its dataset |
| `status` | `domain`, `tool`, `limit` | version, configured capabilities, telemetry. `scripts` lists the **action scripts** (`{scripts: [{id, intent, site, authored, version?, host?}]}`; `domain` filters by site). `tools` / `tool` list learned **extraction tools** per domain (before Phase 8: `scripts` / `script`) |

Examples (MCP `tools/call` arguments):

```jsonc
// hypercrawl_read: one page, then a whole site with change tracking
{ "url": "https://example.com" }
{ "mode": "site", "url": "https://example.com", "maxPages": 50, "track": true }

// hypercrawl_data: cheapest data path; the full ladder under a spend cap
{ "url": "https://news.ycombinator.com", "needle": "points" }
{ "action": "acquire", "url": "https://example.com/item/1", "maxUsd": 0.05 }

// hypercrawl_find
{ "query": "site:example.com pricing" }
{ "action": "map", "url": "https://example.com", "maxPages": 200 }

// hypercrawl_session, then hypercrawl_act on the same page
{ "action": "open", "url": "https://example.com/login" }
{ "action": "snapshot", "sessionId": "<id>" }
{ "action": "click", "sessionId": "<id>", "ref": "<ref from snapshot>" }
{ "action": "close", "sessionId": "<id>" }
```

`hypercrawl_act` write rules: `apply` and `script` are dry-run previews unless
`confirm:true`, and `confirm:true` needs an `idempotencyKey`. Any `act` call with an
`idempotencyKey` runs once per tenant and key: a repeat (or a concurrent duplicate) returns
the first result, and reusing a key with different arguments is refused. This verb-level
record is in-process (24 hours) and does not survive a restart; action scripts also keep
their own receipts (see [Action scripts](actions.md)). A dry-run is never recorded, so the
same key can confirm after a preview.

`core` (the previous default, 11 tools):

| Tool | What it does |
| --- | --- |
| `hypercrawl_crawl` | `mode=page` (default): one rendered page as markdown (`actions`, `includeData`, `format`). `mode=public` (or `public=true`): anonymous bounded HTTP GET only. `mode=site`: crawl a site (`intent=markdown\|data`, scope and budget options, change tracking with `previousHashes` or `track=true`). `mode=map`: URL discovery only |
| `hypercrawl_data` | The `hypercrawl_data` verb above (an action-free call is the old data tool) |
| `hypercrawl_acquire` | Full acquisition ladder under `maxUsd` / `maxSlotSeconds`; returns data plus a per-rung ledger |
| `hypercrawl_extract` | Generated site tools: `action=run` (default; `url`, `domain`, `tool`), `generate` (`public=true` for anonymous HTTP), `list`, `get`, `rename`, `delete` |
| `hypercrawl_agent` | LLM-driven browser toward a `goal` (`driver=dom\|vision`) |
| `hypercrawl_search` | Web search with engine fallback; `scrape=true` adds each result as markdown |
| `hypercrawl_platform` | Structured records from a native provider by `capability` (see below) |
| `hypercrawl_linkedin_read` | LinkedIn pages through the Collector or the tenant's server profile |
| `hypercrawl_auth` | Saved logins and the account pool: `save`, `list`, `delete`, `cookies`, `login_start`, `login_status`, `account_save`, `account_list`, `account_verify`, `account_remove` |
| `hypercrawl_browser` | Persistent browser session: `open` returns `sessionId`; `close`, `list`, `navigate`, `click`, `type`, `upload`, `select`, `scroll`, `key`, `screenshot`, `read_page`, `download`, `tab_open`, `tab_list`, `tab_close` (and `evaluate` with `HYPERCRAWL_EVALUATE=1`) |
| `hypercrawl_runs` | Async runs (when runs are enabled): `start`, `get`, `list`, `dataset` |

Multiplexed tools take an `action` (or `mode`) plus that action's arguments. Arguments are
validated with the same schema as the single-purpose tool, so egress checks and limits apply
the same way.

Other toolsets list the single-purpose tools:

| Toolset | Tools |
| --- | --- |
| `crawl` | `hypercrawl_crawl`, `_crawl_public`, `_crawl_site`, `_map`, `_data`, `_acquire` |
| `browser` | `hypercrawl_browser_open` / `_close` / `_list` / `_navigate` / `_click` / `_type` / `_upload` / `_select` / `_scroll` / `_key` / `_screenshot` / `_read_page` / `_download` / `_tab_open` / `_tab_list` / `_tab_close` / `_evaluate` |
| `auth` | `hypercrawl_auth_save` / `_auth_list` / `_auth_delete` / `_auth_login_start` / `_auth_login_status`, `hypercrawl_cookie_sync`, `hypercrawl_account_save` / `_list` / `_verify` / `_remove` |
| `platforms` | `hypercrawl_platform`, `hypercrawl_linkedin_read` |
| `registry` | `hypercrawl_extract`, `_generate`, `_generate_public`, `_tools`, `_tool_get`, `_tool_rename`, `_tool_delete` |
| `analyze` | `hypercrawl_analyze` (reduced DOM and digest), `hypercrawl_quality` (do stored tools still resolve) |
| `agent` | `hypercrawl_agent`, `hypercrawl_apply` (form filling; dry-run unless `confirm:true`) |
| `runs` | `hypercrawl_run`, `_run_get`, `_run_list`, `_dataset_get` |
| `schedules` | `hypercrawl_schedule_create` / `_list` / `_set_enabled` / `_delete` |
| `webhooks` | `hypercrawl_webhook_create` / `_list` / `_set_enabled` / `_delete` |
| `track` | `hypercrawl_track_list` / `_get` / `_delete` (baselines from `track=true` crawls) |
| `ops` | `hypercrawl_status`, `_setup`, `_metrics`, `_events`, `_speed` |
| `research` | The exact tools scoped research API keys may call: `hypercrawl_crawl_public`, `_crawl_site`, `_search`, `_generate_public`, `_tools`. Research keys may also call a verb whose routed tool and arguments are one of these (e.g. `hypercrawl_read` with `public=true`, `hypercrawl_find` search) |
| `admin` | `hypercrawl_tool_rename`, `_tool_delete` (registry housekeeping; no verb) |
| `legacy` | Every single-purpose tool name from earlier releases (one release, then removed) |

Examples: `HYPERCRAWL_TOOLSETS=verbs,admin`, `HYPERCRAWL_TOOLSETS=legacy` (the single-purpose names), `HYPERCRAWL_TOOLSETS=core,ops`, `HYPERCRAWL_TOOLSETS=core,research` (a server that
serves scoped research keys), `HYPERCRAWL_TOOLSETS=all` (the full pre-toolset list).

Notes on specific tools:
- Site crawls (`mode=site` / `hypercrawl_crawl_site`): every page carries `contentHash` (markdown) or `dataHash` (data); pass `previousHashes` to classify new/changed/unchanged plus a top-level `removed`. `track=true` (optional `trackAs`) stores the baseline per stream in Postgres and returns a `tracking` summary; it needs `DATABASE_URL` and reports the failure without it.
- Saved logins (`hypercrawl_auth`, `auth` toolset) are wired only under `hypercrawl serve`, where the session store lives; elsewhere they report that they are unwired rather than returning an empty list.
- `hypercrawl_metrics` / `_events` / `_speed` read an in-process ring (`HYPERCRAWL_EVENT_RING`, default 500). `speed` reports slot-seconds, not wall-clock time. `metrics` also has an `extension` section: the Chrome extension's error rate, failure reasons and p50/p95 time.

## Upgrading: legacy tool names (breaking change)

The default MCP tool list is now the `verbs` toolset (8 verbs plus `hypercrawl_linkedin_read`).
The single-purpose names from earlier releases, and the previous 11-tool `core` default, are
no longer registered unless you ask for them. A client that calls one of them, for example
`hypercrawl_crawl`, `hypercrawl_acquire`, `hypercrawl_search`, `hypercrawl_browser_open` or
`hypercrawl_auth`, now gets a "tool not found" error from the MCP server.

Two ways to upgrade:

1. **Keep the old names for now.** Set `HYPERCRAWL_TOOLSETS` on the server:

       HYPERCRAWL_TOOLSETS=legacy        # every single-purpose name from earlier releases
       HYPERCRAWL_TOOLSETS=core          # the previous 11-tool default
       HYPERCRAWL_TOOLSETS=crawl         # only hypercrawl_crawl, _crawl_public, _crawl_site, _map, _data, _acquire
       HYPERCRAWL_TOOLSETS=verbs,crawl   # the verbs plus selected old names

   The `legacy` toolset is kept for one release.

2. **Move to the verbs.** Each old name maps to a verb call:

   | Old call | Verb call |
   | --- | --- |
   | `hypercrawl_crawl {url}` | `hypercrawl_read {url}` |
   | `hypercrawl_crawl_public {url}` | `hypercrawl_read {url, public:true}` |
   | `hypercrawl_crawl_site {url, ...}` | `hypercrawl_read {mode:"site", url, ...}` (or `hypercrawl_data {action:"site"}` for data) |
   | `hypercrawl_map {url}` | `hypercrawl_find {action:"map", url}` |
   | `hypercrawl_acquire {url, maxUsd}` | `hypercrawl_data {action:"acquire", url, maxUsd}` |
   | `hypercrawl_extract {url, domain, tool}` | `hypercrawl_data {action:"extract", url, domain, tool}` |
   | `hypercrawl_generate {url}` | `hypercrawl_data {action:"generate", url}` |
   | `hypercrawl_search {query}` | `hypercrawl_find {query}` |
   | `hypercrawl_platform {platform, capability, ...}` | `hypercrawl_data {action:"platform", ...}` (`hypercrawl_find {action:"platform"}` for search) |
   | `hypercrawl_browser_open {url}` | `hypercrawl_session {action:"open", url}` |
   | `hypercrawl_browser_click {sessionId, ref}` | `hypercrawl_act {action:"click", sessionId, ref}` |
   | `hypercrawl_browser_read_page {sessionId}` | `hypercrawl_act {action:"snapshot", sessionId}` |
   | `hypercrawl_agent {url, goal}` | `hypercrawl_act {action:"agent", url, goal}` |
   | `hypercrawl_apply {url, profile, confirm}` | `hypercrawl_act {action:"apply", url, profile, confirm, idempotencyKey}` |
   | `hypercrawl_auth_list` / `hypercrawl_auth_login_start` | `hypercrawl_session {action:"list"}` / `{action:"login_start"}` |
   | `hypercrawl_cookie_sync {domain}` | `hypercrawl_session {action:"check", domain}` |
   | `hypercrawl_schedule_create {...}` | `hypercrawl_watch {action:"create", type:"schedule", ...}` |
   | `hypercrawl_tools {domain}` | `hypercrawl_status {action:"tools", domain}` (before Phase 8 this was `action:"scripts"`, which now lists action scripts) |

   One behaviour differs: through the verb, `apply` with `confirm:true` also needs an
   `idempotencyKey`.

**Breaking change in Phase 8: `hypercrawl_status` `scripts` / `script`.** `action: "scripts"`
used to list learned extraction tools per domain; it now lists the action scripts
(`{scripts: [{id, intent, site, authored, version?, host?}]}`). `action: "script"` (one extraction
tool) is gone. For extraction tools call `action: "tools"` (was `scripts`) and `action: "tool"`
(was `script`); a call still using `script` is refused as an invalid action.

`hypercrawl_status`, `hypercrawl_data`, `hypercrawl_runs` and `hypercrawl_linkedin_read` keep
their names. Called with no `action`, `hypercrawl_data` and `hypercrawl_status` behave as the
old single-purpose tools of the same name.

## Native platforms & the account pool

Every platform has a HyperCrawl native engine. The existing Apify dependency and actor call remain in the codebase temporarily, but are not wired into production requests; native failures do not fall back to Apify. Native results use `engine: "native"` (or `"native:degraded-unblocker"`).

- **TikTok** works anonymously (own stealth browser + a residential exit). Set `HYPERCRAWL_NATIVE_PROXY` to a sticky residential endpoint (a `{session}` placeholder is rotated per capture).
- **Instagram / X / Facebook / LinkedIn** login-wall an anonymous browser, so their native path draws from the **account pool**: a logged-in session, pinned to a sticky exit, is injected into the capture. A pooled account is required for native capture.
- **Reddit / beehiiv / luma** are public — no proxy, no account needed.

Stocking the pool (needs `DATABASE_URL` + `SESSION_ENC_KEY`, and the Collector extension for capture):

    hypercrawl account add --platform instagram --label burner-1 --proxy <sticky-residential-url>
    hypercrawl account verify --platform instagram --label burner-1   # confirm the session authenticates
    hypercrawl account list                                           # health / bans / cooldown / proxy
    hypercrawl account remove --platform instagram --label burner-1   # retire a burned account

`account add` also accepts `--from-browser <chrome|edge|…>` (read the profile's cookie DB instead of the Collector) and `--domain <d>` (override the capture domain). Accounts enroll as `healthy`; the pool selects the least-recently-used healthy account, cools it on a soft failure, and bans it on a challenge — retrying the next healthy account.

**Live smoke scripts.** `scripts/tiktok-capture-smoke.ts`, `scripts/instagram-capture-smoke.ts`, `scripts/x-capture-smoke.ts` (raw capture through a residential proxy), and `scripts/account-capture-smoke.ts <url>` (the full authenticated account-pool path) exercise the native engines against live sites.

## Browser session tools

A stateful surface for driving one page across many MCP calls.
`hypercrawl_session` with `action: "open"` returns a `sessionId`; every `hypercrawl_act`
browser step takes it, so a multi-step interaction (snapshot -> click -> type -> submit) acts
on the same page. An unknown `sessionId` fails loudly rather than silently opening a fresh
page. With `HYPERCRAWL_TOOLSETS=browser` (or `legacy`) the same actions are listed as
single-purpose `hypercrawl_browser_*` tools.

**Close your sessions** (`hypercrawl_session` `action: "close"`). Each pins a real Chromium
context. The server caps them (`HYPERCRAWL_MAX_SESSIONS`, default 4) and sweeps idle ones
after 5 minutes, but an un-closed session holds a slot until then.

- `snapshot` (`hypercrawl_browser_read_page`): interactive-element snapshot with stable `ref` ids; call it before clicking, since refs survive re-renders that break selectors
- `screenshot`: returns an image block
- `download`: fetches in-page so the session's cookies apply
- `scroll`: `direction: "up" | "down"` only; the driver scrolls the page itself, so there is no element target and no horizontal axis

Session steps are paced per action by default (`HYPERCRAWL_HUMANIZE=auto`: fast unless risk or friction calls for careful or safe); see
[Identity, stealth and pacing](identity-and-pacing.md).

## Snapshot reads and ref steps (experimental, opt-in)

Off by default. Set `HYPERCRAWL_SNAPSHOT=1` to turn both on. With it off, tool schemas and
behaviour are unchanged.

- `hypercrawl_read` with `format: "snapshot"` (optional `maxLines`, default 400): renders the
  page in HyperCrawl's own browser and returns a compact accessibility tree. It has one line per
  meaningful node, `@eN` refs on interactive elements, and headings and body text as short text
  lines; wrappers are collapsed. The first line carries a `snapshotId`. Challenge and
  blocked pages are refused with the same structured error as the markdown read.
- `hypercrawl_act` with `action: "observe"` (`sessionId`, optional `maxLines`) snapshots an open
  session's page the same way and returns a `snapshotId`.
- `hypercrawl_act` with `action: "step"` runs one step on the page: `sessionId`, `snapshotId` (the
  latest one), `op` (`click | fill | select | press | scroll | wait | navigate`), and a target by
  `ref` or by `role` and `name`. Each step returns the URL change, a line diff and a new
  `snapshotId`. Steps fail with a typed `code` instead of guessing:
  - `stale_ref`: an older snapshot, a navigation, or an element that is gone;
  - `ambiguous_target`: a name that matches more than one element;
  - `not_found`;
  - `not_actionable`: hidden, disabled, covered or unreachable;
  - `pacing_refused`: a daily cap or quiet hours.
- An irreversible step needs `confirm: true`; without it the step returns `needs_confirmation`
  and names the element. Irreversible means a click on a submit control, or on a button, link
  or menu item named like submit, post, send, publish, reply, comment, delete, buy, pay or
  apply. It also covers Enter inside a form.
- Steps run through the session's driver, so pacing (`HYPERCRAWL_HUMANIZE`) and friction
  recording apply exactly as they do to the other browser steps. So do daily caps and quiet
  hours, which apply only to sessions bound to an account key.

## Model-backed paths (opt-in)

The default build calls no model. The LLM rungs (the DOM agent, set-of-marks, the vision
agent and tool generation) load only when `HYPERCRAWL_LLM=1`; a model credential alone no
longer turns them on. With the setting off:

- `hypercrawl_act action=agent` and `hypercrawl_data action=generate` return an error that
  names `HYPERCRAWL_LLM=1`;
- in `hypercrawl_data action=acquire` the agent, set-of-marks and vision rungs are stubs that
  fail or skip without opening a browser, so the ladder answers from the rungs that need no
  model;
- the CLI `generate` and `agent` commands refuse, and `doctor` warns when a model is
  configured but `HYPERCRAWL_LLM` is off.

To turn them on:

    export HYPERCRAWL_LLM=1
    export ANTHROPIC_API_KEY=sk-...        # or HYPERCRAWL_LLM_PROVIDER=hermes with HERMES_LLM_URL, or cursor

The standalone `hypercrawl-mcp` package also needs `npm install @anthropic-ai/sdk` next to
it (an optional peer). Providers and their settings are in
[CONFIG.md](CONFIG.md#llm-providers).

## Headless mode

`HYPERCRAWL_HEADLESS_MODE` picks the Chromium build:

| Value | Behaviour |
| --- | --- |
| `new` (default) | Full Chromium in new headless mode when it is installed, else the headless shell |
| `auto` | The headless shell for anonymous crawls; full Chromium for account and session browsers |
| `shell` | The headless shell everywhere |

`auto` is opt-in. On the Phase 7 live dev gate (272 pages, read+data n=362) it scored 93.9%
success against 93.4% for the default, and saved 0.08 s per browser page (paired median,
n=130), which is within noise. So the default stays `new`.

## Env

A few common settings. Every setting, with its default, is in [CONFIG.md](CONFIG.md)
(generated from `packages/shared/src/config.ts`).

| Var | Default | Effect |
|---|---|---|
| `HYPERCRAWL_TOOLSETS` | `verbs` | MCP tools to list: toolset names or tool names, comma-separated; `all` lists every tool (see MCP tools and toolsets) |
| `HYPERCRAWL_MAX_SESSIONS` | 4 | Concurrent browser sessions before a browser `open` refuses |
| `HYPERCRAWL_EVENT_RING` | 500 | Acquisition records retained for metrics/events/speed |
| `HYPERCRAWL_CACHE_TTL_MS` | 0 (disabled) | Response-cache entry lifetime for safe API-replay payloads — turn on for repeated public/API-replay reads so unchanged pages are not refetched through a proxy. Also arms the extract-result cache when `HYPERCRAWL_EXTRACT_CACHE_TTL_MS` is unset |
| `HYPERCRAWL_EXTRACT_CACHE_TTL_MS` | *(falls back to `HYPERCRAWL_CACHE_TTL_MS`)* | Extract-tool result cache lifetime. A warm `hypercrawl_extract` hit returns typed fields without `fetchHtml` (Ghost-style sub-ms path). Prefer this when you want extract caching without enabling API-replay caching |
| `HYPERCRAWL_CACHE_MAX_ENTRIES` | 200 | Shared entry cap for response + extract caches; oldest evicted first |
| `HYPERCRAWL_BLOCK_RESOURCES` | *(empty)* | Comma-separated resource types to abort (`image,font,media,stylesheet`) on Playwright (`page.route`) and Puppeteer (CDP blocked URLs). Path-B social captures already drop `image,font,media`. Do not block `stylesheet` when you need a screenshot |
| `HYPERCRAWL_BROWSER_CDP` | *(unset)* | CDP endpoint (e.g. `http://localhost:9222`) of an already-running Chromium to attach to and drive, instead of launching one. Incompatible with a saved session/storageState — attach uses the running browser's own signed-in context |
| `HYPERCRAWL_CB_FAILURE_THRESHOLD` | 3 | Proxy failures before the circuit breaker trips |
| `HYPERCRAWL_CB_RESET_MS` | 60000 | How long a tripped proxy stays skipped |
| `HYPERCRAWL_NATIVE_PROXY` | *(empty)* | Sticky residential endpoint for native Path-B capture (falls back to `HYPERCRAWL_PROXY`). A `{session}` placeholder is rotated per capture. Native social providers stay inert without it. Prefer a dedicated ISP / sticky IProyal exit for X + LinkedIn; keep pay-per-GB residential off the general crawl ladder |
| `HYPERCRAWL_NATIVE_PROXY_X_COM` | *(empty)* | Per-site sticky exit for `x.com` protected reads and account logins |
| `HYPERCRAWL_RESIDENTIAL_PROXY` | *(empty)* | Escalation exit for soft-blocked general sites. Keep this separate from the X/LinkedIn IProyal sticky credential |
| `DATABASE_URL` | *(empty)* | Postgres for the registry + the `platform_accounts` account pool. Absent → the account pool is inert, so the login-walled platforms (IG/X/FB/LinkedIn) can't authenticate and return nothing |
| `SESSION_ENC_KEY` | *(empty)* | AES-256-GCM key (hex-64 or base64→32B) encrypting stored sessions + pooled account state at rest |
| `DATABASE_CONNECTION_TIMEOUT_MS` | 10000 | Maximum wait for a service-pool connection |
| `DATABASE_STATEMENT_TIMEOUT_MS` | 30000 | PostgreSQL limit for one service-role SQL statement |
| `DATABASE_QUERY_TIMEOUT_MS` | 35000 | Client-side limit for one service-role query |

## Cookie Collector extension
The MV3 Collector at `packages/extension/` pulls cookies from your logged-in Chrome on demand. Load it once:

1. Start the bridge: `npx tsx packages/cli/src/index.ts serve` (ws://localhost:9867).
2. `chrome://extensions` → Developer mode → "Load unpacked" → select `packages/extension/`.
3. Open the popup to verify "Local HyperCrawl connected". Press Save on a signed-in site to allow it, or edit the list under Settings.

`hypercrawl_session` `action: "check"` (`hypercrawl_cookie_sync`) prefers a connected Collector. If the Collector is unavailable or sent nothing, the result says so and includes the stored session's age. A known-expired stored session is an error. Values are never returned. A verified Collector save shows up in `hypercrawl_status` `action: "events"` as `session.saved`. See the [Collector README](../packages/extension/README.md).

## Deploy (neb-server)
See `deploy/README.md` for the `systemd --user` install. tl;dr: clone, edit `~/.config/hypercrawl/env`, run `bash ~/hypercrawl/deploy/install.sh`, then point openclaw at `http://<neb-server>:9967/mcp`.
