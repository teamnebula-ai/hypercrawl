# HyperCrawl Usage

## Setup
    npm install
    npx playwright install chromium
    export ANTHROPIC_API_KEY=sk-...   # required for `generate`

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
    npx tsx packages/cli/src/index.ts account add --platform instagram --label burner-1 --proxy http://user:pass@proxy.example.com:12321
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

## Remote agents (HTTP)
Point an HTTP MCP client at `http://<host>:9967/mcp`. Loopback by default; set `HYPERCRAWL_HTTP_HOST=0.0.0.0` to listen on another interface (put TLS and auth in front of it).

## MCP tools and toolsets

The server lists a small default surface. `HYPERCRAWL_TOOLSETS` (comma-separated toolset
names or exact tool names) adds more; `HYPERCRAWL_TOOLSETS=all` lists every tool, including
every name from earlier releases. Unknown names are ignored with a warning on stderr.

Default (`core`, 11 tools):

| Tool | What it does |
| --- | --- |
| `hypercrawl_crawl` | `mode=page` (default): one rendered page as markdown (`actions`, `includeData`, `format`). `mode=public`: anonymous bounded HTTP GET only. `mode=site`: crawl a site (`intent=markdown\|data`, scope and budget options, change tracking with `previousHashes` or `track=true`). `mode=map`: URL discovery only |
| `hypercrawl_data` | Data behind a page: API replay, embedded JSON, markdown floor; `learn=true` records the data API |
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
| `research` | The exact tools scoped research API keys may call: `hypercrawl_crawl_public`, `_crawl_site`, `_search`, `_generate_public`, `_tools` |

Examples: `HYPERCRAWL_TOOLSETS=core,ops`, `HYPERCRAWL_TOOLSETS=core,research` (a server that
serves scoped research keys), `HYPERCRAWL_TOOLSETS=all` (the full pre-toolset list).

Notes on specific tools:
- Site crawls (`mode=site` / `hypercrawl_crawl_site`): every page carries `contentHash` (markdown) or `dataHash` (data); pass `previousHashes` to classify new/changed/unchanged plus a top-level `removed`. `track=true` (optional `trackAs`) stores the baseline per stream in Postgres and returns a `tracking` summary; it needs `DATABASE_URL` and reports the failure without it.
- Saved logins (`hypercrawl_auth`, `auth` toolset) are wired only under `hypercrawl serve`, where the session store lives; elsewhere they report that they are unwired rather than returning an empty list.
- `hypercrawl_metrics` / `_events` / `_speed` read an in-process ring (`HYPERCRAWL_EVENT_RING`, default 500). `speed` reports slot-seconds, not wall-clock time.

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
`hypercrawl_browser` with `action: "open"` returns a `sessionId`; **every other action takes
it**, so a multi-step interaction (read_page -> click -> type -> submit) acts on the same
page. An unknown `sessionId` fails loudly rather than silently opening a fresh page. The
`browser` toolset lists the same actions as single-purpose `hypercrawl_browser_*` tools.

**Close your sessions.** Each pins a real Chromium context. The server caps them
(`HYPERCRAWL_MAX_SESSIONS`, default 4) and sweeps idle ones after 5 minutes, but an
un-closed session holds a slot until then.

- `read_page`: interactive-element snapshot with stable `ref` ids; call it before clicking, since refs survive re-renders that break selectors
- `screenshot`: returns an image block
- `download`: fetches in-page so the session's cookies apply
- `scroll`: `direction: "up" | "down"` only; the driver scrolls the page itself, so there is no element target and no horizontal axis

## Env

| Var | Default | Effect |
|---|---|---|
| `HYPERCRAWL_TOOLSETS` | `core` | MCP tools to list: toolset names or tool names, comma-separated; `all` lists every tool (see MCP tools and toolsets) |
| `HYPERCRAWL_MAX_SESSIONS` | 4 | Concurrent browser sessions before a browser `open` refuses |
| `HYPERCRAWL_EVENT_RING` | 500 | Acquisition records retained for metrics/events/speed |
| `HYPERCRAWL_CACHE_TTL_MS` | 0 (disabled) | Response-cache entry lifetime for safe API-replay payloads — turn on for repeated public/API-replay reads so unchanged pages are not refetched through a proxy. Also arms the extract-result cache when `HYPERCRAWL_EXTRACT_CACHE_TTL_MS` is unset |
| `HYPERCRAWL_EXTRACT_CACHE_TTL_MS` | *(falls back to `HYPERCRAWL_CACHE_TTL_MS`)* | Extract-tool result cache lifetime. A warm `hypercrawl_extract` hit returns typed fields without `fetchHtml` (Ghost-style sub-ms path). Prefer this when you want extract caching without enabling API-replay caching |
| `HYPERCRAWL_CACHE_MAX_ENTRIES` | 200 | Shared entry cap for response + extract caches; oldest evicted first |
| `HYPERCRAWL_BLOCK_RESOURCES` | *(empty)* | Comma-separated resource types to abort (`image,font,media,stylesheet`) on Playwright (`page.route`) and Puppeteer (CDP blocked URLs). Path-B social captures already drop `image,font,media`. Do not block `stylesheet` when you need a screenshot |
| `HYPERCRAWL_BROWSER_CDP` | *(unset)* | CDP endpoint (e.g. `http://localhost:9222`) of an already-running Chromium to attach to and drive, instead of launching one. Incompatible with a saved session/storageState — attach uses the running browser's own signed-in context |
| `HYPERCRAWL_CB_FAILURE_THRESHOLD` | 3 | Proxy failures before the circuit breaker trips |
| `HYPERCRAWL_CB_RESET_MS` | 60000 | How long a tripped proxy stays skipped |
| `HYPERCRAWL_NATIVE_PROXY` | *(empty)* | Sticky residential endpoint for native Path-B capture (falls back to `HYPERCRAWL_PROXY`). A `{session}` placeholder is rotated per capture. Native social providers stay inert without it. Prefer a dedicated ISP / sticky exit for X + LinkedIn; keep pay-per-GB residential off the general crawl ladder |
| `HYPERCRAWL_NATIVE_PROXY_X_COM` | *(empty)* | Per-site sticky exit for `x.com` protected reads and account logins |
| `HYPERCRAWL_RESIDENTIAL_PROXY` | *(empty)* | Escalation exit for soft-blocked general sites. Keep this separate from the X/LinkedIn sticky credential |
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

`hypercrawl_cookie_sync` (MCP) prefers a connected Collector. If the Collector is unavailable or sent nothing, the result says so and includes the stored session's age. A known-expired stored session is an error. Values are never returned. A verified Collector save shows up on `hypercrawl_events` as `session.saved`. See README § Stored cookies through MCP.

## Deploy (self-hosted)
See `deploy/README.md` for the `systemd --user` install. tl;dr: clone, edit `~/.config/hypercrawl/env`, run `bash ~/hypercrawl/deploy/install.sh`, then point your MCP client at `http://<host>:9967/mcp`.
