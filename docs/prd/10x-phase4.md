# HyperCrawl 10x — Phase 4 PRD

Status: phase 4 complete · Base: `claude/10x-phase3` (e3c9b6b) · Branch: `claude/10x-phase4`

## 1. Problem

Phase 3 produced the first real-web numbers (272 pages, 180 hosts): block accuracy 97.1%, FPR 2.3%,
recall 94.3%, data-intent verdicts 88.8% correct. The remaining gaps are on real pages (embedded-JSON
data, HTTP-200 interstitials, late SPA requests), in how much we can trust those numbers (one capture,
one labeller, no scheduled runs, LLM extraction unmeasured), in production accounting and URL-policy
coverage, and in document coverage.

## 2. Method: test-driven development, enforced

Every workstream follows red → green → refactor, and the history must show it:

1. **Red commit** (`test(<area>): …`): failing tests that state the behaviour. The agent records the
   failing `vitest` output (test names + failure reason) in its report.
2. **Green commit(s)** (`feat|fix(<area>): …`): the smallest change that makes them pass.
3. **Refactor commit** (optional), tests still green.
4. A bench suite or metric for every user-visible improvement, with a gate in `bench/metrics.ts`.

A behaviour without a test that failed first is not done. Real-page regressions use scrubbed fixtures
copied from the live corpus into the test tree (no network in tests).

## 3. Workstreams (one subagent each, own worktree off `claude/10x-phase4`)

| Id | Area | Exit target |
| --- | --- | --- |
| R1 | Embedded-JSON data intent (`__NEXT_DATA__`, JSON-LD, `application/json` islands, inline `window.__X__=` state; Greenhouse/Ashby/docs patterns) | live data-intent verdicts ≥ 93% correct, irrelevant successes stay 0; every corpus miss caused by embedded JSON has a fixture test |
| R2 | HTTP-200 block interstitials (branded challenge pages, soft-block shells) | the 3 live misses (Kayak, Autotrader, Mozilla Add-ons) caught; live FPR ≤ 2.3%; offline FPR not worse |
| R3 | Learning captures late requests (SPA settle: network-idle + DOM-quiet window, bounded) | late-loaded data endpoints learned in ≥ 90% of SPA fixtures; added wait ≤ 1.5 s p95 on non-SPA pages |
| R4 | Trust in the numbers: second-vantage capture (browser UA, alternate network/proxy), inter-labeller agreement (Cohen's κ on a sample), scheduled weekly live run + generated results page, LLM-extraction measurement harness | tooling + tests landed; κ computed when a second label file exists; LLM extraction runs end-to-end when a key is set and reports "not measured" otherwise |
| R5 | Production accounting: agent/apply model spend in the daily ledger; browser-context quota shared across replicas and covering agent/apply/account browsers; lease clocks from the database (`now()`) | quota correct across 2 replicas in tests; 0 unledgered spend paths; lease expiry immune to ±5 min host skew |
| R6 | URL-policy gaps: Puppeteer WebSockets, persistent-profile contexts on the CDP guard, popups from an attached tab; `ws` high-severity advisory | each gap has a real-Chromium test that sent a refused request before and none after; `npm audit --omit=dev` high = 0 |
| R7 | Documents: routed on CLI and public crawl paths; OCR for scanned PDFs (optional, flag-gated); Office parsing in the worker; legacy `.doc/.xls/.ppt` where a permissive library exists; Excel dates as ISO | every crawl path returns markdown for documents; scanned fixture text recall ≥ 90% with OCR on; dates ISO |

Migration numbers reserved: R5 `0027`. Only R6 (`ws`) and R7 (OCR / legacy-format libraries, permissive
licences only) may add or change dependencies.

## 4. Non-goals

Upstream PR split, release, migration guide, and the `_ghost_meta` rename (adoption track, deferred).

## 5. Merge order and verification

R6 → R5 → R7 → R3 → R2 → R1 → R4. After each merge: `npm run typecheck`, targeted tests, `npm run bench -- --gate`.
At the end: full suite (plain and with Chromium) against `main`, `BENCH_LIVE=1 --suite live`.

## 6. Known blockers

- No LLM API key on this machine: LLM extraction on the live corpus can be built and tested with a fake
  client, but not measured.
- A second human labeller is needed for a real κ; the tooling accepts a second label file.
- A second network vantage needs a proxy URL (`HYPERCRAWL_PROXY_URL` or similar) to actually capture.

## 7. Phase 4 results (2026-12-12)

All seven workstreams merged on `claude/10x-phase4`; every one has a failing-test commit before its
implementation. Node 22: typecheck clean; bench gate PASS. Full suite without a browser: 5,214 passed /
10 failed / 79 skipped (main: 4,225 / 10 / 41), the same 7 failing files as main. With real Chromium:
5,284 passed / 3 failed — `core/browser.test.ts` and `cli/connect-page-browser.test.ts` load `file://` /
127.0.0.1 pages the egress policy refuses (same on main). The account-leases contention test no longer
times out. `npm audit --omit=dev`: 0 high (was 1), 10 moderate.

| Metric | Phase 3 | Phase 4 | Target |
| --- | --- | --- | --- |
| Live data-intent verdicts correct / irrelevant successes | 88.8% / 0 | 94.9% / 0 | ≥ 93% / 0 |
| Live block accuracy / FPR / recall (tuned on this corpus) | 97.1% / 2.3% / 94.3% | 100% / 0% / 100% | misses caught, FPR ≤ 2.3% |
| SPA late endpoints learned (synthetic) | 83% | 91.7% | ≥ 90% |
| Added learn wait on non-SPA pages, p95 | 4,990 ms | 1,300 ms | ≤ 1,500 ms |
| Model-spend paths recorded in the daily ledger | 1 of 5 | 5 of 5 | all |
| Browser-context quota | per replica, 2 kinds | shared across replicas, 5 kinds | shared |
| Lease theft with 5-min host clock skew | possible | 0 (DB clock) | 0 |
| Refused requests sent in egress gap tests (real Chromium) | 7 of 7 tests | 0 | 0 |
| Document formats / crawl paths returning markdown | 4 / MCP only | 7 / all | all |
| Scanned-PDF text recall with OCR on | none | 100% (1 fixture) | ≥ 90% |

Not measured (blocked on inputs): LLM extraction on the live corpus (no API key), inter-labeller κ (no
second labeller), second-vantage capture (no proxy). The live corpus is now dev data for block detection
and data intent; 7 of the 9 remaining data-intent misses come from a capture-scrubber bug (fixed) that
corrupted saved JSON, so a recapture is needed for a blind number.

Carried forward: recapture the corpus; toolgen spend inside async run jobs; org-account cooldown on host
time; Puppeteer WebSocket check is in-page (defence in depth); attach-mode child-target race not proven;
`.doc` headings; adoption track (upstream PR split, release, migration guide, `_ghost_meta`).
