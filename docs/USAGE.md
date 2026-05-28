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
    npx tsx packages/cli/src/index.ts import ~/.hypercrawl/registry.db
    npx tsx packages/cli/src/index.ts serve   # MCP server over stdio

## Register with Claude Code (local)
Add to your MCP config:
    { "command": "npx", "args": ["tsx", "<repo>/packages/cli/src/index.ts", "serve"] }

Tools exposed: hypercrawl_status, hypercrawl_crawl, hypercrawl_tools, hypercrawl_extract, hypercrawl_generate.

Phase 3 (extension + on-demand cookies) and Phase 4 (neb-server runtime) are tracked in separate plans.
