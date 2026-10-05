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

The optional Puppeteer stealth backend is kept as a runtime dependency rather than bundled into
the stdio executable. This keeps MCP startup reliable across Node versions; select it per job with
`backend: "puppeteer"` when a site needs that escalation path.

### Environment

| Var | Needed for | Notes |
|-----|-----------|-------|
| `ANTHROPIC_API_KEY` | `hypercrawl_agent`, `hypercrawl_generate` | The autonomous agent + tool generation call Claude. |
| `HYPERCRAWL_DATA_DIR` | optional | Registry + saved sessions dir (default `~/.hypercrawl`). |

## Tools

| Tool | What it does |
|------|--------------|
| `hypercrawl_agent` | Autonomous goal-driven browse-and-act loop (hybrid DOM+vision, allowlist/budget guarded). |
| `hypercrawl_crawl` | Fetch a URL rendered and return LLM-ready markdown (SPA actions + pagination supported). |
| `hypercrawl_extract` | Run a generated site tool to pull structured data. |
| `hypercrawl_generate` | Generate reusable extraction tools for a site from its HTML. |
| `hypercrawl_tools` | List generated site tools in the registry. |
| `hypercrawl_cookie_sync` | Pull cookies for a domain (requires the Collector bridge — use `hypercrawl serve`). |
| `hypercrawl_status` | Report version + registry tool count. |

## Run directly

```bash
npx -y hypercrawl-mcp        # stdio MCP server on stdin/stdout
```

Diagnostics go to stderr; stdout is the JSON-RPC channel.

---

Part of [HyperCrawl](https://github.com/teamnebula-ai/hypercrawl). For the HTTP transport (Firebase-gated remote server) and the cookie Collector bridge, use the `hypercrawl serve` CLI.
