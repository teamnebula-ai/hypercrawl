# HyperCrawl

Self-hosted, cookie-aware web automation for agents. HyperCrawl turns websites into
callable MCP tools, crawls and extracts with real browsers, and can use live sessions
from your own logged-in Chrome when a page needs one.

It runs as a local stdio MCP server, an HTTP MCP server, or a plain REST API.

## What it does

- **Crawl and extract.** Render a page (Playwright or Puppeteer, with stealth) and get
  markdown, HTML or structured fields back.
- **Generate tools.** Point it at a page and it writes a reusable, selector-based
  extraction tool you can call again without a model.
- **Acquisition ladder.** `hypercrawl_acquire` tries the cheapest path first (API replay
  and hydration data, then a learned tool, a DOM agent, set-of-marks, and a vision agent)
  under a cost and time budget.
- **Whole-site work.** `hypercrawl_crawl` with `mode=map` discovers same-origin URLs
  (sitemap plus link following); `mode=site` crawls them, with change tracking between runs.
- **Search.** `hypercrawl_search` across DuckDuckGo, Bing, Brave or your own SearXNG,
  with block-aware escalation and optional result scraping.
- **Signed-in pages.** The Collector Chrome extension sends cookies from your own
  browser on demand. Sessions are encrypted at rest.
- **Platforms.** Native providers for TikTok, Instagram, X, Facebook, LinkedIn, Reddit,
  beehiiv and Luma return structured records instead of prose.
- **Escalation for blocked pages.** Direct fetch, then an optional residential proxy,
  CAPTCHA solver and managed unblocker, all opt-in by configuration.

## Quick start

Requires Node 22+.

```sh
git clone https://github.com/teamnebula-ai/hypercrawl-oss.git
cd hypercrawl-oss
npm install
npx playwright install chromium

npx tsx packages/cli/src/index.ts doctor
npx tsx packages/cli/src/index.ts crawl https://example.com
```

Set `ANTHROPIC_API_KEY` for tool generation and the agent tiers. Everything else is
optional; see [`.env.example`](.env.example).

### Use it from an MCP client (stdio)

```json
{
  "mcpServers": {
    "hypercrawl": {
      "command": "npx",
      "args": ["tsx", "/path/to/hypercrawl/packages/cli/src/index.ts", "serve"]
    }
  }
}
```

There is also a standalone stdio package in [`packages/hypercrawl-mcp`](packages/hypercrawl-mcp).

### MCP tools

By default the server lists 11 tools: `hypercrawl_crawl`, `hypercrawl_data`,
`hypercrawl_acquire`, `hypercrawl_extract`, `hypercrawl_agent`, `hypercrawl_search`,
`hypercrawl_platform`, `hypercrawl_linkedin_read`, `hypercrawl_auth`, `hypercrawl_browser`
and `hypercrawl_runs`. Several take an `action` or `mode` argument instead of being split
into many tools (`hypercrawl_browser` covers open, click, type, read_page and the rest).

`HYPERCRAWL_TOOLSETS` adds toolsets (`browser`, `auth`, `ops`, `schedules`, `webhooks`, ...)
or single tools by name; `HYPERCRAWL_TOOLSETS=all` lists every tool, including every name
from earlier releases. See [docs/USAGE.md](docs/USAGE.md#mcp-tools-and-toolsets).

### Run the HTTP server

```sh
npx tsx packages/cli/src/index.ts serve --transport http   # http://127.0.0.1:9967/mcp
```

The HTTP transport serves MCP at `/mcp` and a REST API at `/v1/*`. Remote callers
authenticate with one of:

- a per-user API key (`hc_…`), created with `hypercrawl apikey create` (needs `DATABASE_URL`)
- MCP OAuth for clients such as claude.ai connectors (`HYPERCRAWL_OAUTH_ENABLED=1`)
- a shared service token (`HYPERCRAWL_MCP_TOKEN`)

`HYPERCRAWL_AUTH_DISABLED=1` turns auth off for loopback callers only; remote peers are
still refused.

The server only answers requests whose `Host` is a loopback name, the host of
`HYPERCRAWL_PUBLIC_URL`, or one listed in `HYPERCRAWL_ALLOWED_HOSTS` (comma-separated;
`*` turns the check off), refuses browser `Origin`s outside that list, and requires
`Content-Type: application/json` on JSON POSTs. Crawls and browser navigations refuse
loopback, private, link-local (cloud metadata) and other non-public destinations;
set `HYPERCRAWL_ALLOW_PRIVATE_NETWORK=1` only for local development against local pages.

## Documentation

- [Usage and tools](docs/USAGE.md): CLI commands, the MCP tool list and configuration
- [Self-hosting](deploy/README.md): systemd unit, Docker image and database setup
- [Error codes](docs/error-codes.md)
- [Crawler policy](docs/crawler-policy.md)
- [LinkedIn through your own browser](docs/linkedin-current-profile.md)
- [Collector extension](packages/extension/README.md)

## Configuration highlights

| Variable | Purpose |
| --- | --- |
| `ANTHROPIC_API_KEY` | Tool generation and agent tiers |
| `DATABASE_URL`, `APP_DATABASE_URL` | Postgres for API keys, sessions, account pool, runs and tracking |
| `SESSION_ENC_KEY` | Encrypts stored sessions and account state |
| `HYPERCRAWL_PROXY`, `HYPERCRAWL_PROXIES` | Default egress proxy or pool |
| `HYPERCRAWL_RESIDENTIAL_PROXY` | Escalation exit for soft-blocked pages |
| `HYPERCRAWL_NATIVE_PROXY` | Sticky exit for native platform capture |
| `HYPERCRAWL_METERED_PROXY_HOSTS` | Hosts of a pay-per-GB proxy, for byte metering and pausing |
| `HYPERCRAWL_CAPTCHA_API_KEY` | CAPTCHA escalation rung |
| `HYPERCRAWL_SEARXNG_URL` | Your own SearXNG instance for search |
| `HYPERCRAWL_TOOLSETS` | MCP tools to list (default `core`; `all` for every tool) |

The full list, with defaults, is in [`.env.example`](.env.example) and [docs/USAGE.md](docs/USAGE.md).

## Repository layout

| Package | What it holds |
| --- | --- |
| `packages/core` | Fetching, browsers, proxies, escalation, search |
| `packages/agent` | DOM, set-of-marks and vision agents |
| `packages/toolgen` | Tool generation and replay |
| `packages/platforms` | Native platform providers |
| `packages/mcp-server` | MCP tools and the REST facade |
| `packages/cli` | The `hypercrawl` CLI and HTTP server |
| `packages/registry`, `packages/db` | Persistence (Postgres, Drizzle) |
| `packages/bridge`, `packages/extension` | Collector bridge and Chrome extension |
| `packages/hypercrawl-mcp` | Standalone stdio MCP package |

## Development

```sh
npm run typecheck
npm test
```

Some suites start Postgres with testcontainers (needs Docker) or launch a real browser;
they skip or fail without those.

## Responsible use

Respect each site's terms and robots rules. HyperCrawl applies per-host pacing by default
(`HYPERCRAWL_CRAWL_DELAY_MS`) and can honour robots.txt. Only automate accounts you own or
are authorized to use.

## License

[MIT](LICENSE)
