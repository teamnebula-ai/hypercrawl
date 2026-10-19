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
    npx tsx packages/cli/src/index.ts import ~/.hypercrawl/registry.db
    npx tsx packages/cli/src/index.ts serve                              # stdio MCP + bridge
    npx tsx packages/cli/src/index.ts serve --transport http             # HTTP MCP on 127.0.0.1:9967/mcp + bridge
    npx tsx packages/cli/src/index.ts serve --transport http --http-host 0.0.0.0 --http-port 9967

## Register with Claude Code (local, stdio)
Add to your MCP config:
    { "command": "npx", "args": ["tsx", "<repo>/packages/cli/src/index.ts", "serve"] }

## Wire openclaw / remote agents (HTTP)
Point an HTTP MCP client at `http://<host>:9967/mcp`. Loopback by default; set `HYPERCRAWL_HTTP_HOST=0.0.0.0` to listen on the Tailscale interface.

Tools exposed:
- `hypercrawl_status`
- `hypercrawl_crawl`
- `hypercrawl_map` — discover every same-origin URL on a site (sitemap + BFS link-follow), scoped/bounded; opt-in `respectRobots`, tunable `concurrency` (default 3)
- `hypercrawl_crawl_site` — crawl a whole site: `intent=markdown` (default) or `intent=data` (acquire() ladder per page, aggregate budget). Auth/scope-aware; opt-in `respectRobots`, tunable `concurrency`. Change tracking, both intents: stateless — every page carries `contentHash` (markdown) or `dataHash` (data); pass `previousHashes` to classify new/changed/unchanged + top-level `removed`. Stateful — pass `track=true` (optional `trackAs` stream name) and the server stores the baseline per stream in Postgres and returns a `tracking` summary ({stream, firstRun, changes, removed, saved}); needs `DATABASE_URL`, degrades loud without it
- `hypercrawl_track_list` / `hypercrawl_track_get` / `hypercrawl_track_delete` — list, inspect (`stream`; hash map, first 100 URLs when larger) or delete the tenant's stored tracking baselines; a missing stream is an error
- `hypercrawl_search` — web search front door; `provider` = duckduckgo (default), bing, brave, or searxng (needs `searxngBaseUrl` / `HYPERCRAWL_SEARXNG_URL`); `scrape=true` renders each result to markdown
- `hypercrawl_platform` — extract STRUCTURED records from a supported platform by capability, with or without a URL. `{platform, capability, input?, url?, limit?}`. Providers: `reddit` (posts/search/comments, native), `beehiiv` (posts, native RSS), `linkedin` (profile/company/posts, Apify-backed until milestone 7). Returns `{kind, records[], costUsd, engine}` — `records` carries the platform's own structured fields, never rendered prose.
- `hypercrawl_tools`
- `hypercrawl_tool_get` / `hypercrawl_tool_rename` / `hypercrawl_tool_delete` — inspect, rename or delete one generated tool (`domain`, `tool`, optional `url_pattern`); API-request credentials are redacted, and a missing tool is an error
- `hypercrawl_extract`
- `hypercrawl_generate`
- `hypercrawl_cookie_sync`
- `hypercrawl_analyze` — report a page's structure (reduced DOM + structural digest) without extracting, to decide what is worth generating a tool for
- `hypercrawl_quality` — score a domain's stored tools against the live page: how many fields still resolve, and via the primary selector or a lower-confidence fallback. A tool surviving only on fallbacks is one redesign from breaking
- `hypercrawl_auth_save` / `hypercrawl_auth_list` — capture and inspect stored authenticated sessions. Wired only under `hypercrawl serve` (the session store lives in the CLI); otherwise both report that they are unwired rather than returning an empty list
- `hypercrawl_metrics` / `hypercrawl_events` / `hypercrawl_speed` — per-rung rollup, the raw records behind it, and slot-second percentiles, over an in-process ring (`HYPERCRAWL_EVENT_RING`, default 500). `speed` reports **slotSeconds**, not wall-clock: `AcquireRecord` carries no request duration
- `hypercrawl_setup` — which capabilities are configured vs inert for want of a credential. Wired under `hypercrawl serve`

## Browser session tools

A stateful surface for driving one page across many MCP calls. `hypercrawl_browser_open`
returns a `sessionId`; **every other tool below takes it**, so a multi-step interaction
(read_page -> click -> type -> submit) acts on the same page. An unknown `sessionId` fails
loudly rather than silently opening a fresh page.

**Close your sessions.** Each pins a real Chromium context. The server caps them
(`HYPERCRAWL_MAX_SESSIONS`, default 4) and sweeps idle ones after 5 minutes, but an
un-closed session holds a slot until then.

- `hypercrawl_browser_open` / `_close` / `_list`
- `hypercrawl_browser_navigate` / `_click` / `_type` / `_select` / `_scroll` / `_key`
- `hypercrawl_browser_read_page` — interactive-element snapshot with stable `ref` ids; call it before clicking, since refs survive re-renders that break selectors
- `hypercrawl_browser_screenshot` — returns an image block
- `hypercrawl_browser_download` — fetches in-page so the session's cookies apply
- `hypercrawl_browser_tab_open` / `_tab_list` / `_tab_close`

`_scroll` takes `direction: "up" | "down"` only — the driver scrolls the page itself, so
there is no element target and no horizontal axis.

## Env

| Var | Default | Effect |
|---|---|---|
| `HYPERCRAWL_MAX_SESSIONS` | 4 | Concurrent browser sessions before `hypercrawl_browser_open` refuses |
| `HYPERCRAWL_EVENT_RING` | 500 | Acquisition records retained for metrics/events/speed |
| `HYPERCRAWL_CACHE_TTL_MS` | 0 (disabled) | Response-cache entry lifetime |
| `HYPERCRAWL_CACHE_MAX_ENTRIES` | 200 | Response-cache entry cap; oldest evicted first |
| `HYPERCRAWL_BLOCK_RESOURCES` | *(empty)* | Comma-separated resource types to abort (`image,font,media,stylesheet`). Playwright only. Do not block `stylesheet` when you need a screenshot |
| `HYPERCRAWL_BROWSER_CDP` | *(unset)* | CDP endpoint (e.g. `http://localhost:9222`) of an already-running Chromium to attach to and drive, instead of launching one. Incompatible with a saved session/storageState — attach uses the running browser's own signed-in context |
| `HYPERCRAWL_CB_FAILURE_THRESHOLD` | 3 | Proxy failures before the circuit breaker trips |
| `HYPERCRAWL_CB_RESET_MS` | 60000 | How long a tripped proxy stays skipped |
| `DATABASE_CONNECTION_TIMEOUT_MS` | 10000 | Maximum wait for a service-pool connection |
| `DATABASE_STATEMENT_TIMEOUT_MS` | 30000 | PostgreSQL limit for one service-role SQL statement |
| `DATABASE_QUERY_TIMEOUT_MS` | 35000 | Client-side limit for one service-role query |

## Cookie Collector extension
The MV3 Collector at `packages/extension/` pulls cookies from your logged-in Chrome on demand. Load it once:

1. Start the bridge: `npx tsx packages/cli/src/index.ts serve` (ws://localhost:9867).
2. `chrome://extensions` → Developer mode → "Load unpacked" → select `packages/extension/`.
3. Open the popup to verify "Local HyperCrawl connected". Press Save on a signed-in site to allow it, or edit the list under Settings.

`hypercrawl_cookie_sync` (MCP) and `hypercrawl cookies sync <domain>` (CLI) then return live cookies for any domain you're signed into.

## Deploy (neb-server)
See `deploy/README.md` for the `systemd --user` install. tl;dr: clone, edit `~/.config/hypercrawl/env`, run `bash ~/hypercrawl/deploy/install.sh`, then point openclaw at `http://<neb-server>:9967/mcp`.
