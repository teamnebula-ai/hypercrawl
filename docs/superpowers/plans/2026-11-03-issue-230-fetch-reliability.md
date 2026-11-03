# Issue #230 Fetch Reliability Plan

Track 3 of the multi-fix design. This branch stacks on video crawl enrichment.

## Delivered here

1. Freeze `packages/core/src/__tests__/corpus.json` (20 domains, offline test).
2. MCP `hypercrawl_crawl` uses the same `classifyCrawlBody` contract as REST; video enrichment can rescue EMPTY.
3. REST acquire returns additive `attempts[]` rung attribution.
4. Nightly harness stub: `scripts/corpus-nightly.sh` (hypercrawl-vm only).
5. Live diagnosis (2026-11-03 Asia/Makassar) against production MCP + targeted fixes below.

## Live diagnosis (2026-11-03)

| Target | Sep 2026 (#230) | Live now | Layer | Cause |
|---|---|---|---|---|
| `example.com` | 200 markdown | 200 markdown | — | control OK |
| `prospeo.io/pricing` | 200, empty markdown | rich markdown with `waitUntil=load`; `networkidle` hit MCP `-32001` timeout; public-http EMPTY (Next shell) | wait strategy / client budget | Idle never settles; full 30s idle + fallback exceeded MCP deadline |
| `pioneerservice.com/about-us/` | HTTP 500 | `net::ERR_NAME_NOT_RESOLVED` | DNS | Apex/www no longer resolve (NXDOMAIN) |
| `lincolnelectric.com/.../company` | ConnectTimeout | Akamai `# Access Denied` + `errors.edgesuite.net` returned as **success markdown** | WAF body misclassified | `looksBlocked` knew "access denied"; `classifyCrawlBody` did not |
| `graco.com/.../about-graco.html` | (corpus) | MCP timeout; public crawl BLOCKED | false `looksBlocked` | Cloudflare Bot Management JSD script `/cdn-cgi/challenge-platform/scripts/jsd/main.js` matched the broad challenge marker → 20s challenge wait + wasted escalation |

## Fixes from diagnosis

- **BLOCKED_403 body markers** in `classifyCrawlBody` (Akamai / edgesuite / Incapsula) so WAF refusals are not silently returned as content.
- **Cap `networkidle` attempt** at `NETWORKIDLE_ATTEMPT_MS` (10s) inside `gotoWithFallback` so the `domcontentloaded` fallback still fits typical MCP budgets.
- **Narrow Cloudflare challenge markers** — keep `/h/` + `/orchestrate/` paths; ignore JSD beacons on real pages (Graco).
- **MCP crawl fetch errors** go through `classifyCrawlError` (UNREACHABLE/TIMEOUT/…) for parity with REST.
- **Corpus `why_chosen` refresh** for the three baselines to match current failure modes (still 20 domains; pioneerservice kept as UNREACHABLE sentinel).

## Still follow-up

- Residential / unblocker path for Akamai-hard sites (lincoln) — escalation already exists; production exits may need tuning.
- Raise extractable-text bar to ≥200 chars after boilerplate strip once stripping is reliable.
- Re-probe Graco on production after this lands (expect public + browser crawl to succeed).
