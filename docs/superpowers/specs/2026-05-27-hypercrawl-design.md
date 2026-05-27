# HyperCrawl — Design

Date: 2026-05-27
Status: Approved (design); pending implementation plan
Owner: Shawn Reddy (NEB)
Repo: `teamnebula-ai/hypercrawl` (private)

## 1. Summary

HyperCrawl is a self-hosted, cookie-aware web-automation engine that NEB owns end to end.
It turns any website into callable MCP tools using DOM selectors (not screenshots/vision),
runs those tools headlessly with anti-detection stealth on our own servers, and pulls live
authentication cookies **on-demand** from a real logged-in browser when a crawl hits an
authed site.

It is a clean-room rebuild of the former HyperCrawl (our Feb-2026 fork of the then-open
Ghost). The current Ghost engine is now a proprietary npm package coupled to a hosted SaaS
backend (Clerk/Stripe/Neon), so it cannot be forked or self-owned. We instead reconstruct
the architecture from its public contracts and observed behavior (see
`docs/research/ghost-architecture-recon.md`), dropping all multi-tenant/billing scaffolding.

HyperCrawl works **alongside** Apify: Apify keeps massive-scale managed-actor and proxy-farm
jobs; HyperCrawl owns authed scraping, general web-to-markdown, and structured per-site
extraction.

## 2. Goals / Non-goals

**Goals**
- Own the full stack: our own crawler core, CLI, MCP server, and browser extension.
- On-demand authenticated scraping: fresh cookies pulled just-in-time from a real session.
- Local authoring, server execution: author tools and seed sessions on a dev Mac; run
  unattended crawls headlessly on neb-server.
- Self-hosted, private, modifiable. No external SaaS dependency for the engine.
- Registry-compatible with the surviving `~/.hypercrawl/registry.db` data.

**Non-goals (YAGNI)**
- Multi-tenant cloud mode, Clerk/Stripe/billing, public community-registry SaaS, marketing
  landing page. Revisit only if NEB decides to productize.
- Replacing Apify's massive-scale managed actors / proxy farms.

## 3. Primary use cases (priority order)

1. **General web → LLM-ready content** — arbitrary URL to clean markdown/structured data for
   agents (replaces Apify `rag-web-browser`).
2. **Structured site extraction** — per-domain generated tools (news, ecommerce, SaaS,
   social) callable from agents/MCP.
3. **Authed social scraping** — logged-in LinkedIn first (feeds HyperScale OS outbound),
   then IG/X/Reddit/TikTok for the social trackers. This is the differentiator vs Apify.

## 4. Architecture

TypeScript monorepo, Node >= 20, Playwright. Packages:

```
packages/
  core/        crawl engine: Playwright + stealth, selector resolver, extraction, proxy
               rotation, circuit breaker, content-hash change detection, concurrency caps
  registry/    SQLite tool store (entries / content_hash_map / request_log)
  toolgen/     LLM (Claude) -> tool defs with resilient selectors from a page's DOM
  bridge/      WS protocol shared by server <-> extension (cookie pull, DOM capture, tabs)
  mcp-server/  MCP server: static tool surface + dynamic per-site tools; hosts WS bridge :9867
  cli/         `hypercrawl` CLI
  extension/   Chrome MV3 "HyperCrawl Collector"
  server/      self-host runtime (neb-server): headful stealth Chrome profile + HTTP MCP
  shared/      types, zod schemas, config/env loader
```

### 4.1 Component contracts

- **core** — `crawl(url, opts) -> Page handle`; `resolveSelector(field, dom) -> match`
  (tries primary then ranked fallbacks by confidence); `extract(template, page) -> data`.
  Owns the stealth context factory, proxy pool, circuit breaker, resource blocking. No MCP
  or CLI knowledge. Depends on: Playwright, cheerio, the stealth scripts, `shared`.
- **registry** — typed CRUD over SQLite. `get(domain, urlPattern)`, `upsert(template)`,
  `findByDomain`, `bumpHit`, `recordRequest`, `contentHash` helpers. Schema-compatible with
  the legacy `entries` table so the old `registry.db` can be imported. Depends on:
  better-sqlite3, `shared`.
- **toolgen** — `generate(domainSnapshot) -> Template`. Sends a reduced DOM + instructions
  to Claude, gets back tool defs + selectors with confidence + fallbacks; validates with zod.
  Depends on: Anthropic SDK, `core` (to fetch the snapshot), `shared`.
- **bridge** — defines the WS message protocol (request/response envelopes for
  `cookie.pull`, `dom.capture`, `tab.*`, `ping`) and a typed client/server. Shared by
  `mcp-server` (server side) and `extension` (client side). Depends on: ws, zod, `shared`.
- **mcp-server** — registers the static tool surface and, per connected domain, dynamic
  tools loaded from the registry. Hosts the WS bridge. Routes tool calls into `core`/
  `registry`/`toolgen`. Two transports: stdio (local Claude Code) and HTTP (server/openclaw).
  Depends on: MCP SDK, `core`, `registry`, `toolgen`, `bridge`, `shared`.
- **cli** — thin command layer over the packages (see 4.3). Depends on: all of the above.
- **extension** — Chrome MV3. Connects to the bridge; on `cookie.pull` reads
  `chrome.cookies.getAll({domain})` and returns them; on `dom.capture` returns the active
  tab's reduced DOM; supports tab control. Minimal popup: connection status + per-domain
  allowlist toggle. Depends on: `bridge` (protocol/types only).
- **server** — neb-server runtime: launches a persistent headful stealth Chrome with the
  Collector loaded and a named profile, runs `mcp-server` over HTTP, exposes health, manages
  proxy config and re-auth prompts. Packaged as a `systemd --user` unit. Depends on:
  `mcp-server`, `core`.

### 4.2 Tool definition & registry schema

Tool defs follow the recon schema: MCP `name`/`description`/`inputSchema` plus `_ghost_meta`
(domain, url_pattern, type, selectors{primary, fallbacks[]}, version). Registry `entries`
keeps `(domain, url_pattern, data, hit_count, version, created_at, updated_at)` with the
existing indexes, so the legacy DB imports without migration. (We keep the `_ghost_meta`
key name for drop-in compatibility with the old `registry.db`.)

### 4.3 CLI surface (`hypercrawl`)

```
hypercrawl serve [--stdio|--http] [--port]   # run the MCP server (+ WS bridge)
hypercrawl crawl <url> [--markdown|--json]    # one-shot general extraction
hypercrawl generate <url>                     # toolgen: synthesize tools for a domain
hypercrawl extract <url> --tool <name>        # run a generated tool
hypercrawl tools [<domain>]                   # list registry tools
hypercrawl cookies sync <domain>              # force on-demand cookie pull via bridge
hypercrawl auth save <domain> / auth list     # seed/persist a session (storageState)
hypercrawl import <path-to-registry.db>       # import legacy registry
hypercrawl doctor                             # env/health check (Chrome, bridge, key)
```

## 5. Data flow

- **Author (local Mac).** Your Chrome + Collector extension connect to the local
  `mcp-server` WS bridge. You browse a target (authed if needed); `toolgen` captures the DOM
  via the bridge and asks Claude to synthesize a template; it is saved to the local registry.
  `auth save` persists the session's `storageState`.
- **Promote.** The registry templates + saved sessions sync to neb-server (registry import;
  sessions copied into the server profile).
- **Run (neb-server).** The `server` runtime keeps a persistent stealth Chrome (with the
  Collector + named profile) alive. openclaw/automations call HyperCrawl over HTTP MCP. The
  engine executes the tool headlessly; on an authed request it issues `cookie.pull` over the
  bridge to the resident browser, injects fresh cookies into the Playwright context
  (TTL-cached), and returns structured data.
- **Apify alongside.** A small adapter lets a job delegate to an Apify actor for workloads we
  choose not to self-run (massive scale / managed proxy). HyperCrawl is the default;
  Apify is explicit fallback.

## 6. Error handling & resilience

- **Selector drift** — primary→fallback resolution by confidence; if all fail, the tool
  reports a `stale_selectors` error and can trigger `toolgen` regeneration (bump `version`,
  `regen_count`).
- **Auth/challenge** — expired cookies or a login/anti-bot challenge returns a typed
  `auth_required` error naming the domain, so the server runtime can prompt a re-seed rather
  than silently returning empty data. (No silent empty results.)
- **Bridge offline** — if no extension/browser is connected when cookies are needed, the
  call fails fast with `bridge_unavailable` (does not hang); cached cookies within TTL are
  used if present.
- **Anti-detection** — stealth context + proxy rotation with a circuit breaker
  (`failure_threshold`/`reset_ms`); per-domain min-interval rate limiting.
- **Crash isolation** — one tab/context failure must not take down the server runtime;
  contexts are pooled and recycled.

## 7. Testing strategy

- **core** — unit tests for the selector resolver (primary/fallback/confidence ordering,
  drift) against fixed HTML fixtures; extraction against saved snapshots.
- **registry** — CRUD + legacy-import tests against a temp SQLite file; schema-compat check
  importing a copy of the old `registry.db` shape.
- **bridge** — protocol round-trip tests with an in-memory WS pair (cookie.pull, dom.capture,
  error envelopes, timeouts).
- **toolgen** — schema-validation tests (zod) on generated templates using recorded Claude
  responses (no live API in CI); a thin live smoke test gated behind an env flag.
- **mcp-server** — tool registration + routing tests with a mocked core/registry; dynamic
  per-domain tool loading.
- **cli** — command-level tests invoking the layer with a temp data dir.
- **e2e (manual/gated)** — `crawl` against a stable public page; authed flow against
  LinkedIn behind a credentials/profile flag, not in CI.

## 8. Build phases (each ships independently)

1. **Foundation** — `shared`, `core`, `registry`, `mcp-server` (stdio), `cli serve/crawl/
   extract`, `doctor`. General web → markdown works end to end (no auth). Replaces
   rag-web-browser.
2. **Tool generation** — `toolgen`, dynamic per-site tools, `generate`/`tools`/`import`.
   Structured extraction. Import the legacy `registry.db`.
3. **Cookies & extension** — `bridge`, `extension` (Collector), `cookie_sync`/`auth_save`,
   on-demand cookie pull. Authed scraping working locally — LinkedIn first.
4. **Server runtime** — `server` package, neb-server `systemd --user` unit, headful stealth
   profile, HTTP MCP for openclaw, proxy rotation, monitoring/metrics, Apify adapter.

## 9. Security & ethics notes

- Cookies and `storageState` are credentials: stored only in the local data dir / server
  profile (gitignored), never committed, never logged. Per-domain allowlist gates what the
  extension will hand over.
- Authed scraping targets only NEB's own accounts / authorized access, for first-party use.
- Clean-room: HyperCrawl reimplements contracts and behavior; it does not include Ghost's
  proprietary source, bundle code, or per-site template data. Our templates come from our own
  `toolgen`.
- Per-company credential isolation: HyperCrawl on neb-server uses NEB credentials only.

## 10. Open questions (deferred, not blocking)

- Proxy source for stealth at scale (the residential proxy was retired 2026-05-26) — Phase 4
  decision; start with direct + neb-server IP, add proxy URLs if blocked.
- Local→server session promotion: manual `auth save` + copy for v1; automate later if needed.
