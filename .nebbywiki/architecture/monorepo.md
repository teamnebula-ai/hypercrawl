---
type: concept
title: Package map
description: What each package in the npm workspace owns and how they depend on each other
tags: [architecture, monorepo, packages]
timestamp: 2026-08-29
---

hypercrawl is an npm workspaces monorepo (`packages/*`, `package.json:7`). Twelve packages, layered
roughly bottom-up:

```mermaid
flowchart BT
  shared[shared<br/>config, schema, env loading]
  db[db<br/>Drizzle Postgres schema + client]
  core[core<br/>fetch, extract, waterfall, escalate, ladder engine]
  registry[registry<br/>Postgres-backed stores over db]
  agent[agent<br/>DOM / vision / SoM autonomous loops]
  platforms[platforms<br/>per-site structured-data providers]
  bridge[bridge<br/>WebSocket RPC to the Chrome extension]
  mcp[mcp-server<br/>MCP tool surface + REST façade]
  cli[cli<br/>hypercrawl binary: serve/crawl/agent/auth/account/apikey]
  distmcp[hypercrawl-mcp<br/>thin npx-installable stdio server]
  toolgen[toolgen<br/>LLM-generated selector tools]
  ext[extension<br/>Chrome MV3 Collector]

  db --> registry
  shared --> core
  core --> agent
  core --> platforms
  registry --> mcp
  agent --> mcp
  platforms --> mcp
  bridge --> mcp
  core --> mcp
  mcp --> cli
  bridge --> cli
  mcp --> distmcp
  core --> toolgen
  ext -. WebSocket :9867 .-> bridge
```

## What each package owns

- **`core`** — the engine with no server/CLI concerns: rendering (`browser.ts`), markdown
  conversion, DOM reduction/selector inference, the data waterfall (`acquire.ts`, `waterfall.ts`),
  block-escalation (`escalate.ts`), stealth/fingerprinting, proxy pool, robots/sitemap, crawl
  traversal (`traverse.ts`), and observability primitives. Exported as one flat barrel
  (`packages/core/src/index.ts`). See [The acquire ladder](acquire-ladder.md).
- **`agent`** — the autonomous browse-and-act loops: the DOM tool-calling agent (`loop.ts`,
  `driver.ts`, `guard.ts`), the computer-use vision loop (`vision-loop.ts`), the set-of-marks rung
  (`som-rung-real.ts`), and the form-filling "execute application" orchestrator
  (`execute-application.ts`). See [Browser automation](../workflows/browser-automation.md).
- **`platforms`** — one `PlatformProvider` per social/content site (LinkedIn, Instagram, X,
  TikTok, Facebook, Reddit, beehiiv, Luma) returning structured `records[]` instead of HTML. See
  [Site crawling and platform providers](../workflows/site-crawl-and-platforms.md).
- **`registry`** — the only package that talks to Postgres on hypercrawl's behalf: learned
  templates, encrypted sessions/accounts, API keys, capability memory, crawl snapshots. See
  [Data model](../data-models/schema.md).
- **`db`** — the Drizzle schema (`packages/db/src/schema.ts`) and RLS-aware client roles
  (`_roles.ts`, `client.ts` vs `app-client.ts`).
- **`bridge`** + **`extension`** — a small WebSocket RPC (port 9867 by default) between the server
  process and a Chrome MV3 extension that has a real logged-in browser, used to pull live cookies
  for authenticated crawling.
- **`mcp-server`** — wires everything above into an `@modelcontextprotocol/sdk` `McpServer`
  (`index.ts`) plus a tenant-aware REST façade (`rest-facade.ts`) at `/v1/*`. This is the package
  most of the tool/route logic lives in. See [MCP tools and REST API](../api/tools-and-rest.md).
- **`cli`** — the `hypercrawl` binary (`packages/cli/src/index.ts`): thin command parsing that
  calls into `mcp-server`, `registry`, and `bridge`, plus CLI-only concerns (Firebase auth-token
  minting, session capture from a live browser profile, API-key management).
- **`hypercrawl-mcp`** — the npm-publishable (`npx hypercrawl-mcp`) distribution: a stdio-only
  server that just calls `buildServerDeps()` + `createServer()` from `mcp-server`, with no GCP/
  Firebase/bridge wiring. It's the "run this anywhere, no VM" counterpart to `hypercrawl serve`.
- **`toolgen`** — turns a URL's HTML into a generated extraction `Template` via an LLM (backs
  `hypercrawl generate` and ladder rung 2). See
  [Deploy and the LLM chain](../operations/deploy-and-llm.md) for its provider failover.
- **`shared`** — cross-cutting config loading (`config.ts`, env parsing) and the `Template`/tool
  zod schemas both `registry` and `toolgen` validate against.

## Non-obvious boundary: why `mcp-server` injects instead of importing

`packages/mcp-server/src/index.ts:134-277` (`ServerDeps`) defines several capabilities — `authSave`,
`authList`, `accountSave/List/Verify`, `doctor` — as **optional injected functions** rather than
direct imports, even though the real implementations exist in `@hypercrawl/cli`'s `session.ts` /
`account.ts`. The comment at `index.ts:175-180` explains why: `cli` already depends on `mcp-server`,
so importing the other way would close a dependency cycle. `cli`'s `serve` command
(`packages/cli/src/index.ts:377-398`) wires these in at `buildServerDeps()`. When a caller runs
`hypercrawl-mcp`'s stdio server instead of `hypercrawl serve`, these deps are simply absent and the
corresponding tools return a loud "not wired on this server" message rather than an empty result
(`AUTH_UNWIRED`, `mcp-server/src/index.ts:735-738`).

## Backlog
- The `registry` package's per-file-to-table mapping (accounts.ts/api-keys.ts/capability.ts/
  sessions.ts/snapshots.ts/promote.ts) would be worth its own short page if the schema grows past
  its current 8 tables.
