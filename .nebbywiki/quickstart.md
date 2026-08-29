---
type: overview
title: HyperCrawl quickstart
description: Self-hosted, cookie-aware web-automation engine — what it is, how it's built, and where to go next
tags: [overview, quickstart, mcp, web-scraping, agent]
timestamp: 2026-08-29
---

HyperCrawl is a self-hosted, cookie-aware web-automation engine. It turns websites into callable
tools — MCP tools for an agent, or plain REST for a script — runs them headlessly with stealth on
its own servers, and can pull live auth cookies on demand from a real logged-in browser. It's an
internal NEB tool (`README.md:1-8`), currently in production on the `hypercrawl-vm` GCE VM.

## Why it exists

Naive scraping (one fetch, one parse) breaks constantly: pages get rendered client-side, sites
block datacenter IPs, some data only exists behind a login or an authwalled platform API, and a
selector that worked yesterday silently returns nothing today. HyperCrawl's answer is layered
escalation everywhere it matters — a cheap path is always tried first, and the system climbs to a
more expensive one only when it can *prove* the cheap path didn't actually satisfy the request,
rather than quietly returning boilerplate. That idea repeats at three levels: getting a page through
a block, getting real data off a page, and driving a page an LLM has to operate. See
[The acquire ladder](architecture/acquire-ladder.md) for how those all fit together.

## How it's built

An npm workspace of 12 packages — see [Package map](architecture/monorepo.md) for the full
dependency graph and what each one owns. In short: `core` is the fetch/extract/escalate engine,
`agent`/`platforms` are two different ways of getting structured data off a hard page,
`registry`/`db` are the Postgres-backed persistence layer, and `mcp-server`/`cli`/`hypercrawl-mcp`
are the three ways the whole thing gets exposed to a caller.

## Where to go next

- **[Package map](architecture/monorepo.md)** — the 12 packages, their dependency graph, and why
  `mcp-server` injects some capabilities from `cli` instead of importing them.
- **[The acquire() capability ladder](architecture/acquire-ladder.md)** — how
  `hypercrawl_acquire` climbs from a browserless API replay to a paid specialist, the two-axis
  budget, and the separate block-escalation waterfall underneath every fetch.
- **[MCP tools and REST API](api/tools-and-rest.md)** — the full `hypercrawl_*` tool surface, the
  `/v1/*` REST façade, and per-request API-key tenancy.
- **[Data model](data-models/schema.md)** — the 8-table multi-tenant Postgres schema (RLS-isolated,
  lives in a `hypercrawl` schema so it can be embedded in a host app's own database), and the
  `registry` package that owns it.
- **[Browser automation](workflows/browser-automation.md)** — the DOM tool-calling agent, the
  computer-use vision loop, and the set-of-marks rung: three ways an LLM drives a real browser,
  each backing one ladder tier.
- **[Site crawling and platform providers](workflows/site-crawl-and-platforms.md)** — multi-page
  discovery + stateful change tracking (`hypercrawl_crawl_site`), and the native per-platform
  structured-data providers (Instagram/X/TikTok/Facebook/LinkedIn/Reddit/beehiiv/Luma) with their
  authenticated AccountPool.
- **[Deployment and the LLM chain](operations/deploy-and-llm.md)** — the GCP production topology,
  the generic systemd install, the Hermes → shim-chain → local-Claude-CLI failover, and testing
  conventions.

For the day-to-day tool reference (CLI flags, MCP registration, env vars) rather than architecture,
see `docs/USAGE.md` in the repo — this wiki explains *how* the system works, that doc explains *how
to invoke it*.

## Backlog

Areas touched on in the source but not yet given their own page — worth expanding if someone needs
to work in them:

- **`packages/agent/src/execute-application.ts` / `field-map.ts`** — the `hypercrawl_apply` form-fill
  orchestrator (deterministic field-map + optional long-tail agent + hard dry-run gate) is
  summarized in [Browser automation](workflows/browser-automation.md) but not traced in full.
- **`packages/core/src/heal.ts`** — selector self-repair, and how it feeds
  `registry/promote.ts`'s template-versioning — mentioned but not detailed.
- **`packages/toolgen`** — the LLM-driven selector-template generator behind `hypercrawl generate`;
  its shim-ladder client selection is covered in
  [Deployment and the LLM chain](operations/deploy-and-llm.md), but the prompt/parsing pipeline
  itself (`prompt.ts`, `structuralDigest`) isn't.
- **`packages/bridge` + `packages/extension`** — the Chrome Collector WebSocket bridge (port 9867)
  that lets a local server pull cookies from a real logged-in browser; referenced from
  [Site crawling and platform providers](workflows/site-crawl-and-platforms.md) (account
  enrollment) but not documented as its own protocol.
- **Native-platform-providers roadmap** — run primitives on a Postgres claim queue, and identity
  isolation (WebRTC/WebGL spoofing) for the account pool, tracked in
  `docs/superpowers/specs/2026-08-07-native-platform-providers-design.md`; milestones 2-4 are not
  yet implemented.
- **No CI test workflow** — only CodeQL runs in CI today; `npm test` (vitest, including
  self-skipping smoke tests) is not wired into any GitHub Actions workflow.
