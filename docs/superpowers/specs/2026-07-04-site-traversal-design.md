# Multi-page site traversal (map + crawl) — design

Date: 2026-07-04
Status: Draft — awaiting Shawn's review
Branch: `feat/be-site-traversal`

## Problem

HyperCrawl's tools are all single-URL. `hypercrawl_crawl` is a misnomer — it fetches
one rendered page. The acquire ladder (`acquire()`) climbs cost-ordered rungs for a
single URL. There is no way to say "ingest this whole site" or "give me every URL on
this domain." That multi-page discovery + traversal is the one capability Firecrawl's
`/crawl` and `/map` have that HyperCrawl lacks.

We build it in-house rather than adopt Firecrawl because HyperCrawl's differentiator is
self-hosted, cookie-aware scraping. `FetchOptions` already carries `storageState` /
`proxy` / `stealth`, so an in-house crawler can traverse **authed** sites — which a SaaS
crawler structurally cannot. Adopting Firecrawl would add a per-page vendor bill for the
public-only subset while leaving the authed core (the reason HyperCrawl exists) uncovered.

## Scope (v1)

In scope:
- `hypercrawl_map` — fast URL discovery for a domain (sitemap.xml + on-page link BFS,
  scoped by same-origin / depth / page-count / path globs). Returns the URL inventory.
  No content fetch. Firecrawl `/map` equivalent.
- `hypercrawl_crawl_site` — discover URLs, then pull each page's content by feeding it
  into the existing pipeline (data intent → `acquire()` ladder; markdown intent →
  `fetchRenderedHtml` + `htmlToMarkdown`). Firecrawl `/crawl` equivalent.

Explicitly out of scope for v1 (deferred, not rejected):
- **Search front door** (query → SERP → scrape). Adds an external SERP dependency; its
  value depends on demand we have not confirmed. Revisit after v1.
- **robots.txt gating.** None of HyperCrawl's current tools respect robots (they are
  stealth scrapers by design). Keep the posture consistent; add an opt-in flag later.
- Change-tracking / diffing between crawls.

## Defaulted decisions (Shawn to confirm)

1. Scope = map + crawl, map as the reusable core; search deferred. (YAGNI on search.)
2. Cookie/session-aware from v1 but optional per call — thread `FetchOptions` through so
   an authed `storageState` traverses behind auth walls; absent it, public crawl works.
3. No robots.txt gate in v1 (matches existing stealth-scraper posture).

## Approaches considered

- **A — one monolithic `crawl_site`** that does discovery + fetch internally. Rejected:
  buries the reusable discovery primitive; cannot answer "just give me the URLs."
- **B — map primitive + thin crawl on top (chosen).** A pure BFS traversal core with
  injected fetch/discover, exposed directly as `hypercrawl_map`; `hypercrawl_crawl_site`
  reuses it for discovery then feeds each URL into `acquire()`. Mirrors `acquire.ts`'s
  "orchestration core only, injected runners, unit-testable with fakes" house style.
- **C — a new ladder rung.** Rejected: traversal *orchestrates* the ladder across many
  URLs; it sits above the ladder, not inside it.

## Architecture

Domain-driven, matching the existing split: pure/injectable logic in `packages/core/src`,
thin controllers in `packages/mcp-server/src`.

### Core modules (`packages/core/src`)

- `sitemap.ts` — **pure.** Parse a `sitemap.xml` document (and sitemap-index files that
  point at child sitemaps) into a list of URLs. Input: XML text (+ base URL for resolving
  index children the caller then fetches). No network of its own.
- `links.ts` — **pure.** Given rendered HTML, a base URL, and scope rules, extract all
  `<a href>` targets, resolve them against the base, drop non-http(s) and off-scope links,
  and dedupe. Scope rules: same-origin (default), optional include/exclude path globs.
- `traverse.ts` — the **orchestration core.** A breadth-first traversal that takes injected
  `fetchPage(url) → html` and `discoverLinks(html, base) → url[]` plus limits, and produces
  an ordered list of discovered URLs with per-URL status. Owns: the frontier queue, the
  visited-set (cycle safety), depth tracking, and the page-count / depth / wall-clock caps.
  No browser, network, or LLM of its own — fully unit-testable with fakes, exactly like
  `acquire.ts`. Sitemap URLs seed the frontier at depth 0 before BFS begins.

### MCP controllers (`packages/mcp-server/src`)

- `hypercrawl_map` — wires `traverse` with the real fetch (`fetchRenderedHtml`, threading
  `FetchOptions`) and a real sitemap fetch. Input: `url`, optional `maxPages`, `maxDepth`,
  `includePaths`, `excludePaths`, `sameOriginOnly`, plus the standard `backend`/`headless`.
  Output: `{ urls: string[], count, stoppedReason? }`.
- `hypercrawl_crawl_site` — runs `traverse` for discovery, then maps each frontier URL
  through the content pipeline under an **aggregate** budget:
  - `intent: "markdown"` (default) → `fetchRenderedHtml` + `htmlToMarkdown` per URL.
  - `intent: "data"` → `acquire()` per URL (data intent, per-URL two-axis budget).
  - Aggregate budget: `maxPages`, total `maxUsd`, total `maxSlotSeconds` across the whole
    crawl. Halts the moment any aggregate cap trips.
  - Output: `{ pages: [{ url, markdown?, data?, via, blocked?, reason? }], count,
    totalCostUsd, totalSlotSeconds, stoppedReason? }`.

Note: the existing `hypercrawl_crawl` (single-page fetch) is left untouched to avoid a
breaking rename; the new site crawler is `hypercrawl_crawl_site` to disambiguate.

## Data flow

```
seed URL
  → GET /sitemap.xml (fast, authoritative)         [sitemap.ts]
  → BFS: fetch page → extract+scope on-page links  [traverse.ts + links.ts]
  → scope filter (same-origin default, depth cap, page cap, path globs)
  → ordered URL frontier
      map:   return the frontier (URLs only)
      crawl: each URL → acquire() | fetch→markdown → aggregated results
             halt when aggregate budget trips (loud, partial + reason)
```

## Error handling & budget

- Per-page fetch failure is recorded on that URL's status and skipped — never fatal to the
  traversal. A dead link does not abort the crawl.
- The traversal core owns depth / page-count / wall-clock caps.
- Crawl adds the USD + slot-second aggregate guard, reusing `acquire()`'s two-axis budget
  model but summed across pages (a per-page budget is not a crawl budget).
- A budget-tripped crawl returns everything gathered so far plus an explicit
  `stoppedReason` (`"max_pages"` / `"max_usd"` / `"max_slot_seconds"` / `"time"`), matching
  the ladder's loud-failure convention — never a silent truncation that reads as "done."

## Testing (TDD)

- `sitemap.ts`, `links.ts` — pure unit tests: sitemap-index recursion, malformed XML,
  relative/absolute/protocol-relative href resolution, same-origin + glob scoping, dedupe.
- `traverse.ts` — unit tests with fake `fetchPage`/`discoverLinks`, no network: BFS order,
  cycle/dedup safety, depth cap, page cap, budget/limit trip and `stoppedReason`.
- `hypercrawl_map` / `hypercrawl_crawl_site` — server-level tests with a fake fetch and a
  fake `acquire`, in the style of the existing `server.test.ts`: URL inventory shape, crawl
  aggregation, aggregate-budget halt, per-page failure isolation.

## Addendum (2026-07-04) — deferred items now completed

Both items originally deferred below are now in scope for this PR:

### Search front door — `hypercrawl_search`
- Provider: **DuckDuckGo HTML** (`https://html.duckduckgo.com/html/?q=…`) scraped through the
  existing `fetchRenderedHtml`. Chosen because it needs no API key, returns static HTML, and
  keeps search self-hosted (on-thesis) rather than adding a paid search API or Apify actor.
- `packages/core/src/serp.ts` (pure): `parseDuckDuckGoHtml(html)` → `[{url,title,snippet?}]`,
  decoding DDG's `/l/?uddg=…` redirect wrapper and deduping. Provider-specific parser kept in
  its own module so Bing/Brave/SearXNG can be added later without touching the tool.
- Tool `hypercrawl_search(query, maxResults?, scrape?, backend?, headless?)`: fetch → parse →
  top `maxResults`; when `scrape`, also render each result to markdown (reusing `htmlToMarkdown`).
  Returns `{ results:[{url,title,snippet?,markdown?}], count }`.

### robots.txt gating — opt-in `respectRobots`
- `packages/core/src/robots.ts` (pure): `parseRobots(txt, userAgent?)` → `isAllowed(pathname)`.
  Honors User-agent groups (specific UA else `*`), `Disallow`/`Allow` with longest-match
  precedence, and basic `*`/`$` path wildcards.
- `hypercrawl_map` / `hypercrawl_crawl_site` accept `respectRobots` (default **false**, matching
  the existing stealth-scraper posture). When true, `/robots.txt` is fetched once and the matcher
  filters both discovered links and sitemap seeds (the user-provided seed URL is always allowed).

## Enhancements (2026-07-04) — the "future" items now shipped

All three items originally listed as future are done:
- **Additional SERP providers** — `serp.ts` has a `SerpProvider` abstraction; `hypercrawl_search`
  takes `provider` = duckduckgo (default) / bing / brave / searxng (JSON, `searxngBaseUrl`).
- **Crawl concurrency** — `traverse` fetches a wave of up to `concurrency` pages in parallel
  (default 3, budget-bounded so it never overshoots `maxPages`); exposed on map + crawl_site.
- **Cross-crawl change tracking** — STATELESS: `crawl_site` (markdown) returns a `contentHash`
  per page and, given `previousHashes`, classifies each new/unchanged/changed + a `removed` list.
  The caller owns persistence (a JSON blob) — no DB.

## Out-of-scope / future

Both items below shipped 2026-07-06 (`feat/be-stateful-change-tracking`; design:
`docs/superpowers/specs/2026-07-06-hypercrawl-stateful-change-tracking-design.md`):

- ~~Stateful (DB-backed) change tracking that auto-compares to the last crawl~~ — `track` /
  `trackAs` on `crawl_site`, `crawl_snapshots` table + `SnapshotStore`.
- ~~Change tracking for `intent=data`~~ — `dataHash` (canonical-JSON sha256) gives data crawls
  the same classification model.
