# HyperCrawl Usage (Phase 1)

## Setup
    npm install
    npx playwright install chromium

## CLI
    npx tsx packages/cli/src/index.ts doctor
    npx tsx packages/cli/src/index.ts crawl https://example.com
    npx tsx packages/cli/src/index.ts crawl https://example.com --format html
    npx tsx packages/cli/src/index.ts tools
    npx tsx packages/cli/src/index.ts import ~/.hypercrawl/registry.db
    npx tsx packages/cli/src/index.ts serve   # MCP server over stdio

## Register with Claude Code (local)
Add to your MCP config:
    { "command": "npx", "args": ["tsx", "<repo>/packages/cli/src/index.ts", "serve"] }

Tools exposed: hypercrawl_status, hypercrawl_crawl, hypercrawl_tools, hypercrawl_extract.

Phase 2 (tool generation + structured extraction), Phase 3 (extension + on-demand cookies),
and Phase 4 (neb-server runtime) are tracked in separate plans.
