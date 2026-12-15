# Phase 6 F4: structural reuse check for learned tools

Status: implemented. Module `packages/core/src/dom-structure.ts`; evaluation `bench/exp/structure-eval.ts`.

## What it does

On a revisit, decide from the page's DOM STRUCTURE (not its content) whether a stored learned tool still fits:

- `structureFingerprint(html, { selectors? })`: structural skeleton. Kept: tag names, nesting, id, role, input type, `data-*` attribute names, class tokens (digits and hash-like parts normalised, state classes such as `active` dropped). Ignored: text, attribute values, comments, `head`, script/style/noscript/template, svg internals, `br`, inline formatting tags (transparent). Runs of identical sibling subtrees collapse, so list length does not matter. Output is small JSON: root hash, a 128-value bottom-k sketch of subtree hashes (similarity), up to 64 named regions, and, when selectors are given, per-selector dependencies (container subtree hash plus ancestor-chain hash).
- `structureDiff(a, b)`: Dice similarity (0..1) and the regions that changed or were added.
- `reuseDecision(stored, currentHtml, toolSelectors)`: `reuse` when the structure is identical, or when every region the tool's selectors depend on is unchanged (other parts may have changed or moved), or (old records without dependencies) similarity >= `REUSE_MIN_SIMILARITY` (0.95); `heal` when a tool region changed but similarity >= `HEAL_MIN_SIMILARITY` (0.3); `regenerate` below that.

## Integration

- `_ghost_meta.structure` (optional, `StructureFingerprintSchema` in shared) is stamped by toolgen when a template is generated and when `regenerateExtractor` promotes a refreshed tool. Templates are stored as jsonb, so there is no DB migration; records without it parse and behave as before.
- `runExtractTool` consults the decision when the tool carries a fingerprint and reports it as `result.structure = { decision, similarity, reason }`. It is advisory: the tool always runs (the heal cascade can rescue a restyled page that scores `regenerate`). Callers (F3 benchmark, escalation) can use `reuse` to skip verification or browser work and `regenerate` to go straight to regeneration.
- `HYPERCRAWL_STRUCTURE_REUSE` (default 1). 0 = no check and no metadata (previous behaviour).

## Evaluation (dev only, 272 pages captured twice; numbers only)

Same page over time: similarity p25..max = 1.000, p10 = 0.947, min = 0.601. 227 of 272 identical structure. Markdown content changed on 72 pages; 45 of those had identical structure, 61 had similarity >= 0.9. (202 pages changed at the HTML byte level, almost all nonce/analytics noise: the structure hash ignores it.) Fingerprint cost: 4.3 ms per page on 365 KB average real pages (2.4 ms parse, htmlparser2).

Same host, different page (197 pairs): p10 0.17, p25 0.38, p50 0.78, p75 1.0. Different sites (3965 pairs): p90 0.000, mean 0.009.

False reuse: for 145 gold extraction fields (selector derived offline on the old snapshot, value present on both), the stored selector still returned the gold value on the newer snapshot 145 of 145 times; `reuse` was decided 138 times (114 identical, 24 by tool-region dependencies), 0 wrong. Stronger test, cross-page (selector learned on page A, run on same-host page B, 123 cases, 99 right): with dependencies, 31 `reuse` and 0 wrong; without dependencies (old records), `reuse` at similarity >= 0.95 was 16 cases, 0 wrong (0.90: 20 and 0 wrong; 0.80: 65 and 3 wrong). Different-host pairs (161): all `regenerate`, none `reuse`. At `HEAL_MIN` 0.3, 12 `regenerate` cases of which 1 would still have worked.

Limits: the two snapshots are close in time, so real redesigns are rare in the data (min similarity 0.60); the false-reuse evidence for large drift comes from the cross-page test. Gold fields are mostly headline/author style values.
