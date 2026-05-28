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
    npx tsx packages/cli/src/index.ts serve   # MCP + bridge on stdio

## Register with Claude Code (local)
Add to your MCP config:
    { "command": "npx", "args": ["tsx", "<repo>/packages/cli/src/index.ts", "serve"] }

Tools exposed:
- `hypercrawl_status`
- `hypercrawl_crawl`
- `hypercrawl_tools`
- `hypercrawl_extract`
- `hypercrawl_generate`
- `hypercrawl_cookie_sync`

## Cookie Collector extension

The MV3 Collector at `packages/extension/` pulls cookies from your logged-in Chrome on demand. Load it once:

1. Run `npx tsx packages/cli/src/index.ts serve` (starts the bridge on `ws://localhost:9867`).
2. Open `chrome://extensions` → enable Developer mode → "Load unpacked" → select `packages/extension/`.
3. Click the Collector icon to verify "Connected to bridge", and (optionally) set a per-domain allowlist.

Then `hypercrawl_cookie_sync` (MCP) or `hypercrawl cookies sync <domain>` (CLI) returns fresh cookies for any domain you visit.

## Roadmap

Phase 4 (neb-server runtime — systemd, headless stealth profile, HTTP MCP for openclaw, proxy rotation) is tracked in a separate plan.
