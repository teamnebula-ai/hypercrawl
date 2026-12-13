# hypercrawl-mcp

HyperCrawl as an **MCP server**. Gives any MCP client (Claude Code, Claude Desktop, …) an autonomous browser agent plus crawl / extract / tool-generation tools over the Model Context Protocol.

## Install

Add it to your MCP client config — no clone, no build:

```jsonc
{
  "mcpServers": {
    "hypercrawl": {
      "command": "npx",
      "args": ["-y", "hypercrawl-mcp"],
      "env": { "ANTHROPIC_API_KEY": "sk-ant-…" }
    }
  }
}
```

Or with Claude Code:

```bash
claude mcp add hypercrawl -e ANTHROPIC_API_KEY=sk-ant-… -- npx -y hypercrawl-mcp
```

### One-time browser install

The agent / crawl tools drive a real browser, so install Chromium once:

```bash
npx playwright install chromium
```

The server still starts without it (non-browser tools work) and prints this reminder on stderr.

### Environment

| Var | Needed for | Notes |
|-----|-----------|-------|
| `ANTHROPIC_API_KEY` | `hypercrawl_agent`, `hypercrawl_extract` `action=generate` | The autonomous agent + tool generation call Claude. |
| `HYPERCRAWL_DATA_DIR` | optional | Registry + saved sessions dir (default `~/.hypercrawl`). |
| `HYPERCRAWL_TOOLSETS` | optional | Tools to list: toolset or tool names, comma-separated; `all` for every tool. |

## Tools

The default surface (11 tools) is the same as `hypercrawl serve`:

| Tool | What it does |
|------|--------------|
| `hypercrawl_crawl` | Read pages as markdown: `mode=page` (default), `public`, `site` or `map`. |
| `hypercrawl_data` / `hypercrawl_acquire` | The data behind a page: cheap waterfall, or the full ladder under a budget. |
| `hypercrawl_extract` | Generated site tools: `action=run` (default), `generate`, `list`, `get`, `rename`, `delete`. |
| `hypercrawl_agent` | Goal-driven browse-and-act loop (DOM or vision driver, allowlist/budget guarded). |
| `hypercrawl_search` | Web search with engine fallback. |
| `hypercrawl_platform` / `hypercrawl_linkedin_read` | Structured platform records; LinkedIn pages. |
| `hypercrawl_auth` | Saved logins and the account pool (`action=list`, `save`, `cookies`, ...). |
| `hypercrawl_browser` | Persistent browser session (`action=open`, `read_page`, `click`, `type`, ...). |
| `hypercrawl_runs` | Async runs, when a run store is wired. |

Set `HYPERCRAWL_TOOLSETS=all` for every tool, including the single-purpose names from earlier
releases (`hypercrawl_generate`, `hypercrawl_tools`, `hypercrawl_cookie_sync`, `hypercrawl_status`, ...).
Toolsets are listed in [docs/USAGE.md](../../docs/USAGE.md#mcp-tools-and-toolsets).

## Run directly

```bash
npx -y hypercrawl-mcp        # stdio MCP server on stdin/stdout
```

Diagnostics go to stderr; stdout is the JSON-RPC channel.

---

Part of [HyperCrawl](https://github.com/teamnebula-ai/hypercrawl-oss). For the HTTP transport (authenticated remote server) and the cookie Collector bridge, use the `hypercrawl serve` CLI.
