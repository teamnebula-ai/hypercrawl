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
- `hypercrawl_search` — web search front door; `provider` = duckduckgo (default), bing, brave, or searxng (needs `searxngBaseUrl` / `HYPERCRAWL_SEARXNG_URL`); `scrape=true` renders each result to markdown
- `hypercrawl_platform` — extract STRUCTURED records from a supported platform by capability, with or without a URL. `{platform, capability, input?, url?, limit?}`. Providers: `reddit` (posts/search/comments, native), `beehiiv` (posts, native RSS), `linkedin` (profile/company/posts, Apify-backed until milestone 7). Returns `{kind, records[], costUsd, engine}` — `records` carries the platform's own structured fields, never rendered prose.
- `hypercrawl_tools`
- `hypercrawl_extract`
- `hypercrawl_generate`
- `hypercrawl_cookie_sync`

## Cookie Collector extension
The MV3 Collector at `packages/extension/` pulls cookies from your logged-in Chrome on demand. Load it once:

1. Start the bridge: `npx tsx packages/cli/src/index.ts serve` (ws://localhost:9867).
2. `chrome://extensions` → Developer mode → "Load unpacked" → select `packages/extension/`.
3. Open the popup to verify "Connected to bridge" and (optionally) set a per-domain allowlist.

`hypercrawl_cookie_sync` (MCP) and `hypercrawl cookies sync <domain>` (CLI) then return live cookies for any domain you're signed into.

## Deploy (neb-server)
See `deploy/README.md` for the `systemd --user` install. tl;dr: clone, edit `~/.config/hypercrawl/env`, run `bash ~/hypercrawl/deploy/install.sh`, then point openclaw at `http://<neb-server>:9967/mcp`.
