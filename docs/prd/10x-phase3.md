# PRD: HyperCrawl 10x, Phase 3 — scale, fidelity, documents, real-world proof

Status: phase 3 complete · Base: `claude/10x-phase2` (1b4c75f) · Branch: `claude/10x-phase3`

## 1. Problem

Phase 2 made HyperCrawl cheaper on repeat runs, smaller to load and tenant-safe. It is not yet ready for
heavy multi-tenant production or for claims about the real web:

- **One process, no quotas.** MCP HTTP sessions live in process memory, so a second replica breaks sessions; no
  tenant can be limited in requests, concurrent browsers or spend; the Docker image is single-stage and heavy.
- **Accounts are not leased.** Platform accounts can be used by two workers at once, with no cooldown after a block.
- **Browser fidelity.** Stealth values are static rather than derived from the browser actually running. Phase 2's
  navigation fetch-through sends document requests from Node's TLS stack, and subresource redirect hops are only
  caught after they are sent.
- **Documents are invisible.** PDF and Office files are not extracted; the agent has no compact accessibility
  (aria) snapshot mode.
- **The benchmark is hand-written.** Every number so far comes from fixtures we wrote. There is no blind,
  real-page corpus and no published results.
- **Phase 2 residuals.** Learning cannot catch a stale API returning a well-shaped wrong record without a needle;
  API-key scopes are assigned by tool-name patterns; the capability store is not routed through `inTenant`;
  handler help strings name pre-Phase-2 tool names.

## 2. Goals and success metrics

| Goal | Metric | Phase 2 | Target |
| --- | --- | --- | --- |
| Scale | MCP HTTP session survives a request landing on a second replica | no | yes (shared state or sticky routing, tested) |
| Scale | Per-tenant limits enforced (req/min, concurrent browsers, USD/day) | none | all three, with 429 + Retry-After |
| Scale | Docker image size | baseline | −40% (multi-stage), same health checks |
| Accounts | Concurrent double-use of one account in a contention test | possible | 0 |
| Accounts | Account reused during its post-block cooldown | possible | 0 |
| Fidelity | UA / client hints / navigator values match the running browser version | static | exact match, tested |
| Fidelity | Redirect hops (navigation and subresource) to refused addresses sent | some | 0, from Chrome's own stack |
| Documents | PDF / DOCX / XLSX / PPTX text + tables extracted | none | ≥ 95% text recall on the doc suite |
| Documents | Aria snapshot mode tokens vs DOM markdown on agent pages | n/a | ≤ 50% |
| Proof | Real-page benchmark corpus (blind, never tuned on) | 0 pages | ≥ 200 |
| Proof | Published results page | none | static page generated from bench results |
| Residuals | Stale wrong-record answers without a needle (learning suite) | undetected | 0 |
| Residuals | Tools whose scope comes from a name pattern | all | 0 (explicit metadata) |

## 3. Non-goals (Phase 4)
Hosted SaaS control plane and billing, Kubernetes manifests/operators, mobile-app scraping, CAPTCHA solving changes.

## 4. Workstreams (one subagent each, own worktree off `claude/10x-phase3`)

Every workstream: Node 22; `npm run typecheck`, targeted vitest and `npm run bench -- --gate` must pass. New
env vars must be declared in `packages/shared/src/config.ts` and `npm run gen:env` run (a test enforces it).
New metrics get a bench suite and baselines. Drizzle snapshots stay one-line JSON. Pre-assigned migration
numbers: Q1 `0025`, Q2 `0026`. Only Q4 may add npm dependencies.

### Q1 — Scale and quotas
Owns the HTTP server/session handling in `cli/src/index.ts` (and wherever MCP transports are held), new
`mcp-server/src/quota.ts`, `Dockerfile`, `deploy/**`, migration `0025`.
- Shared MCP session state (Postgres or a pluggable store) or documented sticky routing with a test that a
  session continues on a second server instance.
- Per-tenant quotas: requests/min, concurrent browser contexts, USD/day spend (from the acquire ledger);
  429 with `Retry-After`; configurable defaults and per-tenant overrides.
- Multi-stage Docker build (build deps out of the runtime image), image size measured; graceful drain kept.

### Q2 — Account-pool leasing
Owns `platforms/src/pool.ts`, account selection in `registry/src/accounts.ts` (and org accounts),
`mcp-server/src/account-browser.ts`, migration `0026`.
- Leases with TTL + heartbeat, acquired with `FOR UPDATE SKIP LOCKED` (in-memory equivalent without a DB).
- Cooldown after a detected block or challenge; per-account rate budgets; release on crash via TTL.
- Contention test: N workers × M accounts, 0 double-use; cooldown test.

### Q3 — Browser fidelity (stealth + Chrome-native egress)
Owns `core/src/stealth.ts`, `core/src/fingerprint.ts`, the egress browser guard in `core/src/egress.ts`,
guard wiring in `core/src/browser.ts`.
- Derive UA, `Sec-CH-UA*`, `navigator.userAgentData`, platform and WebGL vendor coherently from the running
  browser's real version/platform; tests per backend.
- Replace Node fetch-through with Chrome-native interception (CDP `Fetch` domain, which pauses each redirect hop
  including subresources) so every hop is checked before it is sent from Chrome's own network stack. Keep
  the Node path only as a fallback; measure with real Chromium.

### Q4 — Documents and aria snapshots
Owns new `core/src/documents/**`, content-type routing hunks in the crawl/acquire fetch path, the snapshot mode
in `agent/src/driver.ts` (and a `snapshot` option on the agent tool), new bench suite `documents`.
- PDF, DOCX, XLSX, PPTX → markdown with tables; size/page caps; scanned-PDF detection (report, no OCR).
- Aria snapshot mode (Playwright `ariaSnapshot`) for the agent with refs for actions; token comparison bench.

### Q5 — Real-world benchmark and results page
Owns `bench/live/**`, new `bench/capture.ts`, `bench/corpus/**` (gitignored raw + committed manifest),
`bench/report/**`, `docs/benchmark.md`.
- Capture tool: fetch a URL list politely (robots.txt, rate limit, identifying UA), store snapshot + headers,
  scrub PII/tokens; label gold answers.
- ≥ 200 real pages across categories (product, article, docs, listings, jobs, SPA, blocked/challenge), labelled
  once and never used for tuning (blind set).
- Live suite over the corpus (block detection, data intent, extraction) reported separately from fixtures.
- Static results page generated from bench JSON (metrics, per-category tables, history), no third-party HTML
  published — metrics only.

### Q6 — Correctness residuals
Owns `mcp-server/src/acquire-tool.ts`, `core/src/waterfall.ts`, `registry/src/capability.ts`,
`mcp-server/src/toolsets.ts` (scope metadata), `requiredToolScope` in `cli/src/auth-gate.ts`, string-only edits
to help/error text in `*-tools.ts` and `core/src/linkedin-session.ts`, `bench/suites/learning.ts` + fixtures.
- Record-identity check for learned replays/extractors without a needle (e.g. the page's own id, canonical URL,
  title or key field must agree with the returned record); stale wrong-record cases in the learning suite → 0.
- Explicit `scope` on every tool/facade action; `requiredToolScope` reads metadata, fails closed for unknown tools.
- Capability memory through `inTenant`; FORCE RLS stays green.
- Help and error strings use the Phase 2 tool names.

## 5. Merge order and verification
Q6 → Q4 → Q3 → Q2 → Q1 → Q5. After each merge: typecheck, targeted tests, bench gate. End: full suite against
`main`, results appended here and to the shared doc, push to the private repo only.

## 6. Risks
- Shared session state adds latency → measure p50/p95 per request; keep in-memory mode for single replica.
- CDP Fetch interception may not be available on every backend (Puppeteer/CDP attach) → keep the Node fallback.
- Real-page corpus raises copyright/privacy concerns → raw snapshots stay out of git and out of the results page.
- New document parsers add dependencies and attack surface → caps, sandboxed parsing, `npm audit` clean for added deps.

## 7. Phase 3 results (2026-12-12)

All six workstreams merged on `claude/10x-phase3`. Node 22: typecheck clean; bench gate PASS. Full suite without a
browser: 5,023 passed / 10 failed / 61 skipped (main: 4,225 / 10 / 41), the same 7 failing files as main. With real
Chromium: 5,074 passed / 4 failed — `core/browser.test.ts` and `cli/connect-page-browser.test.ts` load `file://` /
127.0.0.1 pages the Phase 1 egress policy refuses (same on the base), and the `account-leases` contention test times out
under full-suite load (passes 9/9 alone).

| Metric | Phase 2 | Phase 3 | Target |
| --- | --- | --- | --- |
| MCP call / browser session on a second replica | no | yes (forwarded, ~4 ms with Postgres) | yes |
| Per-tenant limits (req/min, browsers, USD/day) | none | all three, 429 + Retry-After, off by default | all three |
| Docker image (arm64, on disk / compressed) | 4.2 GB / 1.1 GB | 2.34 GB / 563 MB (−44% / −49%) | −40% |
| Account double-use (20 workers × 3 accounts × 40 rounds) | possible | 0 | 0 |
| UA / client hints match running browser | Chrome/124 vs HeadlessChrome 159 | match (both backends) | match |
| Refused redirect hops sent (nav, subresource, worker, popup, OOPIF) | some | 0, from Chrome's stack | 0 |
| Egress guard overhead (ms/page, 50 subresources) | 18.0 | 14.7 | — |
| Document text recall (PDF/DOCX/XLSX/PPTX, synthetic) | none | 100% | ≥ 95% |
| Aria snapshot tokens vs DOM | n/a | 44.5% | ≤ 50% |
| Real-page blind corpus | 0 | 272 pages, 180 hosts | ≥ 200 |
| Live block accuracy / FPR / recall | — | 97.1% / 2.3% / 94.3% | — |
| Live data-intent verdicts correct / irrelevant successes | — | 88.8% / 0 | — |
| Stale wrong records without a needle | undetected | 0 of 5 | 0 |
| Tools scoped by name pattern | all | 0 (67 explicit) | 0 |

Merge notes: Q2's migration is `0025_account_leases`, Q1's is `0026_scale_quotas` (renumbered, snapshot regenerated);
benchmark suite conflicts resolved by keeping every suite; new settings declared in the config schema.

Carried to Phase 4: data-intent misses on real pages whose data sits in embedded JSON (Greenhouse, Ashby, docs
sites); 3 live missed blocks (HTTP-200 interstitials); LLM extraction unmeasured on the live corpus (no key);
Puppeteer WebSocket egress; persistent-profile contexts still on the route guard; browser-context quota is per
replica and skips agent/apply/account browsers; agent and apply model spend not in the daily ledger; documents not
routed on the CLI and public crawl paths, no OCR, Office parsing in-process; lease clocks rely on host time.
