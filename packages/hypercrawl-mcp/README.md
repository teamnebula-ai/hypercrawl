# hypercrawl-mcp

HyperCrawl as an **MCP server**. Gives any MCP client (Claude Code, Claude Desktop, …) read, data, search, browser-session and action tools over the Model Context Protocol. The default build calls no model; the autonomous agent and tool generation are opt-in (`HYPERCRAWL_LLM=1`).

## Install

Add it to your MCP client config — no clone, no build:

```jsonc
{
  "mcpServers": {
    "hypercrawl": {
      "command": "npx",
      "args": ["-y", "hypercrawl-mcp"]
    }
  }
}
```

Or with Claude Code:

```bash
claude mcp add hypercrawl -- npx -y hypercrawl-mcp
```

To enable the model-backed tools, add `HYPERCRAWL_LLM=1` and a model credential, and install
the optional SDK next to the server (`npm install @anthropic-ai/sdk`):

```bash
claude mcp add hypercrawl -e HYPERCRAWL_LLM=1 -e ANTHROPIC_API_KEY=sk-ant-… -- npx -y hypercrawl-mcp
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
| `HYPERCRAWL_LLM` | `hypercrawl_act` `action=agent`, `hypercrawl_data` `action=generate`, the agent rungs of `action=acquire` | Off by default. Set `1` to enable the model-driven tools; they then also need a model (below) and `npm install @anthropic-ai/sdk` next to the server (an optional peer). |
| `ANTHROPIC_API_KEY` | the same, with `HYPERCRAWL_LLM=1` | The autonomous agent + tool generation call Claude. A key alone does not enable them. |
| `HYPERCRAWL_DATA_DIR` | optional | Registry + saved sessions dir (default `~/.hypercrawl`). |
| `HYPERCRAWL_TOOLSETS` | optional | Tools to list: toolset or tool names, comma-separated (default `verbs`); `legacy` for the names from earlier releases, `all` for every tool. |

## Tools

The default surface (the `verbs` toolset, 9 tools) is the same as `hypercrawl serve`:

| Tool | What it does |
|------|--------------|
| `hypercrawl_read` | A page (`mode=page`, default; `public=true` for an anonymous GET) or a site (`mode=site`) as markdown. |
| `hypercrawl_data` | Structured data: `action=get` (default), `acquire`, `extract`, `generate`, `inspect`, `quality`, `platform`, `site`. |
| `hypercrawl_act` | Browser steps on an open session, `agent`, `apply` and `script` (dry-run unless `confirm:true` with an `idempotencyKey`). |
| `hypercrawl_find` | Web search (default), a site's URL map, platform search. |
| `hypercrawl_session` | Saved logins, the account pool, opening and closing browser sessions. |
| `hypercrawl_watch` | Schedules, webhooks and change-tracking streams. |
| `hypercrawl_runs` | Async runs and their datasets, when a run store is wired. |
| `hypercrawl_status` | Version, setup, telemetry and learned tools (state reads only). |
| `hypercrawl_linkedin_read` | LinkedIn pages through the Collector or the tenant's server profile. |

**Breaking change:** earlier releases listed 11 single-purpose tools by default
(`hypercrawl_crawl`, `hypercrawl_acquire`, `hypercrawl_extract`, `hypercrawl_agent`,
`hypercrawl_search`, `hypercrawl_auth`, `hypercrawl_browser`, ...). A client that still calls
those names gets "tool not found" unless you set `HYPERCRAWL_TOOLSETS=core` (that old
default) or `HYPERCRAWL_TOOLSETS=legacy` (every single-purpose name, kept for one release).
The mapping to verbs is in [docs/USAGE.md](../../docs/USAGE.md#upgrading-legacy-tool-names-breaking-change).
`HYPERCRAWL_TOOLSETS=all` lists every tool.

## Run directly

```bash
npx -y hypercrawl-mcp        # stdio MCP server on stdin/stdout
```

Diagnostics go to stderr; stdout is the JSON-RPC channel.

---

Part of [HyperCrawl](https://github.com/teamnebula-ai/hypercrawl). For the HTTP transport (Firebase-gated remote server) and the cookie Collector bridge, use the `hypercrawl serve` CLI.
