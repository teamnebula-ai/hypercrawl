# HyperCrawl architecture

Diagram sources are in [img/diagrams](img/diagrams) (Mermaid; re-render with `npx @mermaid-js/mermaid-cli`).

This page shows how a request moves through HyperCrawl: from the agent, through the server, to the web and back. Every box names the module that does the work. Paths are relative to `packages/`.

- [1. System overview](#1-system-overview)
- [2. How a request gets in](#2-how-a-request-gets-in)
- [3. Reading a page](#3-reading-a-page-hypercrawl_read)
- [4. Getting data: the acquisition ladder](#4-getting-data-the-acquisition-ladder-hypercrawl_data-actionacquire)
- [5. Taking actions safely](#5-taking-actions-safely-hypercrawl_act)
- [6. Security and tenancy](#6-security-and-tenancy)
- [7. Package map](#7-package-map)

## 1. System overview

![HyperCrawl system overview](img/diagrams/system-overview.png)

**The three ways in all share one server build.** `createServer` (`mcp-server/src/index.ts`) registers every tool, and the toolset filter (`HYPERCRAWL_TOOLSETS`, default `verbs`) decides which ones an agent sees. The REST facade reuses the same dependencies without going through MCP. CLI commands call `core` directly.

## 2. How a request gets in

![How a request gets in](img/diagrams/request-entry.png)

- **Auth** is `cli/src/auth-gate.ts`.
- **Quotas** are in `mcp-server/src/quota.ts`.
- **Session routing** is `cli/src/mcp-session-router.ts`. Replicas are stateless except for open browser sessions, which stay on the replica that owns them; calls that land on another replica are forwarded.

## 3. Reading a page (`hypercrawl_read`)

![Reading a page](img/diagrams/read-path.png)

- **Plain fetch first** is `core/src/fetch-first.ts`. A page only skips the browser if its plain HTML already holds the real content. It is used for markdown reads that need no clicks, no stored login and no platform provider. On the dev benchmark, about half of all pages are served this way.
- **Rendering and escalation** are `core/src/browser.ts` and `core/src/escalate.ts`.
  - The whole request shares one page deadline (`HYPERCRAWL_PAGE_BUDGET_MS`, default 30 s).
  - A sign-in wall stops the ladder: no proxy can fix it, so HyperCrawl says so.
- **Classification** is `core/src/page-class.ts` with `mcp-server/src/site-tools.ts`. This is where "honest answers" come from: a page that isn't real content returns a [typed error](error-codes.md).
- **Markdown** is `core/src/markdown.ts`. It picks the main content region and drops navigation and boilerplate.
- **Experimental:** `HYPERCRAWL_SNAPSHOT=1` adds `format: "snapshot"`, a compact accessibility tree with stable `@ref`s.

## 4. Getting data: the acquisition ladder (`hypercrawl_data action=acquire`)

![The acquisition ladder](img/diagrams/data-ladder.png)

- **The ladder** is `core/src/acquire.ts` with `mcp-server/src/acquire-tool.ts`. It always tries the cheapest rung first, checks the budget before each rung, and starts later visits at the tier that worked last time.
- **"Verified" means the answer was checked.** The requested value must appear in what is returned. Getting just a markdown page, or data that doesn't contain the value, counts as a miss, not a success. That rule is why "success with irrelevant data" fell from 7 cases to 0.
- **Learning:** after a win on a page pattern, the next visit to that pattern can be one plain fetch (Tier 0, `HYPERCRAWL_READ_SCRIPTS`, on by default). On the repeat-visit benchmark, that applied to 70% of sites, at a median of 0.34 s.
- **The model tiers are off by default.** They load lazily, and the default build makes no model calls.

## 5. Taking actions safely (`hypercrawl_act`)

![Taking actions safely](img/diagrams/act-sequence.png)

- **Commit safety** is in `mcp-server/src/commit-once.ts`, `scripts/src/runtime.ts` and `scripts/src/verify.ts`.
  - Previews come first.
  - Commits need `confirm:true` and an `idempotencyKey`.
  - The key is claimed *before* the irreversible step, so a retry can't post twice.
  - Postconditions are checked after the step.
- **Irreversible steps** (send, submit, pay, delete) are detected in `browser/src/pacing-auto.ts`. In snapshot step mode they also need confirmation.
- **Human pacing** (`HYPERCRAWL_HUMANIZE=auto`) is fast by default. It slows down for signed-in accounts, commit steps, or a site that shows friction. See [identity and pacing](identity-and-pacing.md).

## 6. Security and tenancy

![Security and tenancy](img/diagrams/security.png)

- **Egress:** one policy guards every way out (`core/src/egress.ts`). Crawling an intranet on purpose needs an explicit `HYPERCRAWL_ALLOW_PRIVATE_NETWORK`.
- **Tenancy:** the app role runs under row-level security, with the tenant set per transaction (`db/src/app-client.ts`). Cross-tenant isolation is covered by an 88-test matrix (Phase 2).
- **Secrets:** saved sessions are encrypted with `SESSION_ENC_KEY` (`registry/src/crypto.ts`). Credentials come only from environment variables.
- **Bridge:**
  - The WebSocket bridge accepts only Chrome-extension origins, with an optional extension-ID allowlist and token.
  - The Collector listens on 127.0.0.1 only and requires a bearer token.

## 7. Package map

Arrows point from a package to the packages it imports.

![Package map](img/diagrams/package-map.png)

| Package | Role |
| --- | --- |
| `core` | Fetch-first, rendering, page classification, escalation, egress, markdown, the acquisition ladder |
| `browser` | Page drivers, ref-based steps, form filling, human pacing |
| `scripts` | Action scripts, their runtime, postcondition checks and receipts |
| `platforms` | Native providers (TikTok, Instagram, X, Facebook, LinkedIn, Reddit, beehiiv, Luma) |
| `mcp-server` | Tool registration, the 9 verbs, toolsets, quotas, the REST facade |
| `cli` | The `hypercrawl` CLI, the HTTP server, auth and session routing |
| `registry`, `db` | Postgres access, encryption, learned tools, account leasing, receipts |
| `router` | The request log. Route choosers exist, but they are only evaluated in simulation |
| `toolgen`, `agent` | Extractor generation and the model-backed agents, loaded only with `HYPERCRAWL_LLM=1` |
| `bridge`, `extension` | The link to your own Chrome for signed-in pages |
