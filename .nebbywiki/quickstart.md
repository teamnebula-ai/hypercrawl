# Quickstart

Use Node 22 or newer, as required by the [root package](../package.json). The repository uses npm workspaces and TypeScript source. For local development:

```bash
npm ci
npx playwright install chromium
npm run doctor
npm run typecheck
npm test
```

`doctor` reports configuration and browser availability; it does not perform an authenticated crawl. Browser tests require Chromium. On Linux, install Playwright's system dependencies when the host lacks them. The [CI workflow](../.github/workflows/ci.yml) uses Node 22, installs Chromium with `--with-deps`, then runs TypeScript and Vitest.

Read [.env.example](../.env.example) before configuring capabilities. Supply `DATABASE_URL` for persistent registry/session operations and `SESSION_ENC_KEY` for encrypted sessions. Follow the [root database guidance](../README.md) for schema setup. Database provisioning and migrations require a separate operator action; starting the server does not authorize either.

For the development CLI entrypoint:

```bash
npm run serve
```

The [CLI](../packages/cli/src/index.ts) implements `doctor`, `crawl`, `jobs`, `tools`, `import`, `generate`, `extract`, `cookies`, `auth`, `account`, `agent`, `apikey` and `serve`. Data acquisition, mapping, site crawling, search and persistent browser operations use MCP tools; consult the [usage reference](../docs/USAGE.md) for those capabilities.

For a published stdio MCP client, the executable is `hypercrawl-mcp`. Its [builder](../packages/hypercrawl-mcp/src/server.ts) uses the shared MCP dependency factory. Optional capabilities depend on credentials and injected services. The published stdio entrypoint omits the Collector bridge; the `serve` CLI wires that bridge.

Use the [architecture page](architecture.md) to understand escalation and budgets, [API and data](api-and-data.md) for identity and persistence, and [workflows and operations](workflows-and-operations.md) for authenticated crawling and deployment. Check an installation's revision before treating these source descriptions as runtime behavior.
