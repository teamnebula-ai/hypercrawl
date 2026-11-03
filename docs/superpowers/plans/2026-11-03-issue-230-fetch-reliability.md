# Issue #230 Fetch Reliability Plan

Track 3 of the multi-fix design. This branch stacks on video crawl enrichment.

## Delivered here

1. Freeze `packages/core/src/__tests__/corpus.json` (20 domains, offline test).
2. MCP `hypercrawl_crawl` uses the same `classifyCrawlBody` contract as REST; video enrichment can rescue EMPTY.
3. REST acquire returns additive `attempts[]` rung attribution.
4. Nightly harness stub: `scripts/corpus-nightly.sh` (hypercrawl-vm only).

## Still follow-up after live diagnosis

- Documented layer+cause for pioneerservice / lincolnelectric / prospeo against production.
- Targeted fetch-layer fixes proven by that diagnosis.
- Raise extractable-text bar to ≥200 chars after boilerplate strip once stripping is reliable.
`}