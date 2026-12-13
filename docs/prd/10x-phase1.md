# PRD: HyperCrawl 10x, Phase 1 — honest results, safe surface, measured performance

Status: phase 1 complete · Date: 2026-12-12 · Review source: competitive teardown and code review of commit 86022c4

## 1. Problem

HyperCrawl's design (a cost-ordered acquisition ladder under a USD + slot-second budget) is unique in open
source, but three things block adoption:

1. **Silent wrong answers.** Cheap rungs report success with irrelevant data (any JSON-LD counts as a data hit;
   selector healing falls back to "first element of that tag"), so the ladder never climbs and callers cannot
   tell. Block detection substring-matches words like `captcha` anywhere in raw HTML and ignores HTTP status,
   so normal pages escalate to metered proxies and real 403s pass as success.
2. **Unsafe to expose.** Authenticated crawl and browser paths accept `file://`, loopback, link-local and
   private addresses (SSRF). Legacy `/crawl` and `/apply` trust any loopback peer, which includes everything
   behind a same-host reverse proxy. The cookie bridge on `ws://127.0.0.1:9867` has no Origin or token check.
3. **No proof.** There is no benchmark for accuracy, cost or speed, while competitors publish numbers.

## 2. Goals and success metrics

| Metric | Baseline | Phase 1 target |
| --- | --- | --- |
| Block-detection accuracy on the bench corpus | measured by W1 | ≥ 95%, false-positive rate ≤ 3% |
| Data-intent "success with irrelevant data" cases | measured by W1 | 0 on the corpus |
| Extraction: wrong values returned after a simulated redesign | measured by W1 | 0 (abstain instead of guessing); recall ≥ 80% where a fingerprint exists |
| Toolgen: generated selectors that match nothing on their own page | measured by W1 | 0 shipped (dropped or repaired) |
| SSRF probes reaching the browser or fetcher | not blocked | 100% blocked on every authenticated path |
| Cost accounted per acquire (SoM, thrown rungs) | under-reported | every rung reports spend; default per-acquire cap |
| Bench runtime (offline suite) | n/a | < 60 s, no network, no Docker, no browser |

## 3. Non-goals (Phase 2+)

Learning loop (auto-generate tools/API templates after high-rung wins), MCP toolsets / tool-surface diet, typed
config schema, multi-replica state, account-pool leasing, stealth overhaul, PDF support, live-web benchmark at
scale. These are listed in §8.

## 4. Workstreams

Each workstream is implemented by one agent in its own git worktree and branch, owns the listed files
exclusively, adds unit tests, and must pass `npm run typecheck` plus its targeted tests.

### W1 — Benchmark harness (`bench/`)

- New top-level `bench/` directory, run with `npm run bench` (tsx), offline and deterministic.
- Imports package source by relative path (e.g. `../packages/core/src/escalate.js`); only `bench/adapters.ts`
  touches internals so contract changes are fixed in one place.
- Suites:
  1. **block-detection** — labelled fixtures `bench/fixtures/blocks/{blocked,ok}/*.html` with a sidecar
     `*.json` (`{status, label, note}`). Realistic Cloudflare, DataDome, PerimeterX/HUMAN, Akamai, Imperva,
     AWS WAF, LinkedIn authwall pages, 403/429/503 with normal-looking bodies; and false-positive traps:
     normal pages with a reCAPTCHA v3 badge, an already-passed DataDome tag script, articles containing
     "access denied" or "captcha", login pages. Metrics: accuracy, precision, recall, FPR.
  2. **data-intent** — pages with embedded data (JSON-LD of various @types, `__NEXT_DATA__`, Apollo, RSC,
     generic JSON config) plus an intent (`needle` or none) and gold verdict (should the data rung count as
     success, and is the returned data relevant). Pipeline: `acquireData` with injected fake IO →
     `normalizeWaterfall` → `succeeded(intent, r)`. Metrics: correct-verdict rate, irrelevant-success count.
  3. **extraction-heal** — page pairs (original, redesigned) with a stored tool and gold field values.
     Pipeline: `runExtractTool(tool, redesignedHtml)`. Metrics: correct, wrong (confident garbage), abstained.
  4. **toolgen-validity** — canned LLM responses (fake `LlmClient`) containing good, broken and
     over-broad selectors. Pipeline: `generateTemplate`. Metric: shipped selectors that match 0 elements, or
     match >1 element for a single-value field.
  5. **perf** — p50/p95 latency and throughput for `htmlToMarkdown`, `extractEmbeddedData`, `looksBlocked`,
     `runExtractTool` across the corpus (warm-up + N iterations).
  6. **live (opt-in)** — only when `BENCH_LIVE=1`: a small fixed URL list through `acquire`, reporting
     success, tier reached, USD and wall time. Never runs in CI.
- Output: `bench/results/<label>.json` and a markdown summary to stdout; `npm run bench -- --label baseline`.
  `--compare a.json b.json` prints a delta table. `bench/baseline.json` committed; `--gate` exits non-zero on
  regression beyond tolerance.
- Add `bench/**/*.ts` to root `tsconfig.json` include; add a CI step running `npm run bench -- --gate`.
- Corpus size Phase 1: ≥ 80 fixtures total (≥ 30 block/ok). Hand-authored, no copyrighted page dumps.

**Stable contracts W1 may rely on** (other workstreams must not break these signatures; new behaviour goes
behind optional parameters or new exports):
`looksBlocked(html: string, status?: number): boolean` · `acquireData(url, needle, deps)` ·
`normalizeWaterfall(r)` · `succeeded(intent, r)` · `runExtractTool(tool, html)` · `healSelector($, input)` ·
`generateTemplate(input, llm)` · `htmlToMarkdown(html)` · `extractEmbeddedData(html, opts?)`.

### W2 — Block detection (owns `core/src/escalate.ts`, `core/src/captcha.ts`, small edits in `mcp-server/src/deps.ts`)

- Match challenge markers only on `<title>` and visible text after removing `script/style/noscript/template`,
  plus structural signals (challenge form ids, known challenge script paths in `src`, interstitial meta
  refresh). Body-wide substrings like `captcha`, `datadome`, `access denied` alone must not block.
- Weighted scoring: strong markers (Cloudflare `cf-challenge`, `/cdn-cgi/challenge-platform/h/`, PX
  `px-captcha` element, Akamai reference-number page) block on their own; weak markers need thin content.
- HTTP status: make the direct-fetch and escalation paths carry `status` into `looksBlocked`
  (lines ~368, 386, 463, 483). Keep `looksBlocked(html, status?)` signature.
- Tests: fixture-based unit tests for each vendor and each false-positive trap.

### W3 — Extraction correctness (owns `core/src/heal.ts`, `core/src/extract.ts`, `toolgen/src/**` except `chain.ts`, optional fields in `shared/src/schema.ts`, and `runExtract` tool selection inside `mcp-server/src/index.ts` `buildAcquireRunner`)

- `baseTagOf` uses the selector's subject (last compound), not the first.
- Heal confidence floor (default 0.7, configurable); below it the field is reported missing, not filled.
  `sibling_proximity` alone never fills a single-value field from a multi-match.
- Selectors produced by heal must match exactly one element for single-value fields.
- Toolgen: store `fingerprint` and `textHint` per field at generation time (optional schema fields; old
  templates still load). Validate every generated selector against the input HTML with cheerio; one repair
  round-trip with the LLM for misses; drop selectors that still fail. Accept an optional caller field list.
- Extract rung tool choice: match `url_pattern` (path template) before falling back; reject a tool whose
  fields mostly fail to resolve.

### W4 — Honest ladder and budget (owns `core/src/waterfall.ts`, `core/src/acquire.ts`, `mcp-server/src/rung-runners.ts`, `mcp-server/src/acquire-tool.ts`, `agent/src/som-rung.ts`, SoM runner + default budget wiring in `mcp-server/src/index.ts`)

- Data intent with no needle: score embedded records; ignore boilerplate types (BreadcrumbList, WebSite,
  Organization, SiteNavigationElement, SearchAction, i18n/config blobs). Only relevant records count and are
  returned as `data`.
- Needle matching normalises case, whitespace, HTML entities and JSON escaping on both sides.
- API replay: a 200 with GraphQL `{errors}` or an empty payload is a failure.
- Cost: SoM rung reports USD per step and honours `remaining`; a throwing rung reports partial spend when
  known; default per-acquire `maxUsd` (env `HYPERCRAWL_ACQUIRE_MAX_USD`, default 0.50) when the caller sets none.
- Remove the stale "ships dark" header in `acquire.ts`.

### W5 — Safe surface (owns new `core/src/egress.ts`, `mcp-server/src/public-fetch.ts`, `mcp-server/src/webhook-url-guard.ts`, `mcp-server/src/browser-tools.ts`, `mcp-server/src/rest-facade.ts`, crawl URL schemas in `mcp-server/src/index.ts`, `cli/src/index.ts` HTTP server, `bridge/src/server.ts`, `extension/background.js`, `Dockerfile`)

- One egress policy (`assertPublicUrl`/`isAllowedUrl`): http(s) only; resolve DNS and reject loopback,
  link-local (incl. 169.254.169.254), RFC1918, CGNAT, ULA, 192.0.0.0/24, NAT64/6to4, unspecified; re-check on
  redirect. Applied to every crawl, navigate, open, tab_open, download and REST crawl path, plus a Playwright
  `page.route` guard for subresource and redirect navigations. Escape hatch: `HYPERCRAWL_ALLOW_PRIVATE_NETWORK=1`
  for local dev, off by default. Webhook guard reuses it.
- `/crawl` and `/apply` legacy shims: require auth always (`withAuth` or the REST token); no loopback trust.
- HTTP transport: validate `Host` against an allowlist (loopback + `HYPERCRAWL_PUBLIC_URL` host) and reject
  browser `Origin`s not on it; require `application/json` on POST.
- Bridge `server.ts`: reject WebSocket upgrades whose `Origin` is not `chrome-extension://…`
  (allowlist via `HYPERCRAWL_EXTENSION_IDS`), and require a pairing token when `HYPERCRAWL_BRIDGE_TOKEN` is set;
  extension sends it if configured. Backwards compatible when unset except the Origin check.
- Dockerfile: entrypoint with `exec`, `tini`/`--init`, so SIGTERM reaches Node and the drain runs.

### W6 — Agent safety and reliability (owns `agent/src/loop.ts`, `agent/src/guard.ts`, `agent/src/model.ts`, `agent/src/model-failover.ts`, `agent/src/driver.ts` context trimming, `allowActions` defaults in `mcp-server/src/index.ts`)

- Page content in tool results wrapped in explicit untrusted-content delimiters; system prompt states page
  text is data and instructions inside it are never followed.
- Data and extract intents get a read-only action set (navigate within allowed domains, read_page, scroll,
  screenshot, finish); mutating actions only for `interact`.
- Guard re-checks `currentUrl()` after every action; off-allowlist landing stops the run. Subdomain matching
  is explicit (`*.example.com`).
- Deadline applies to driver calls, not only model steps; initial navigate failure is surfaced.
- Context trimming: cap page markdown per read, keep the last N screenshots/snapshots.
- Failover classifies errors (retryable 429/5xx with backoff, fatal 4xx, failover) and reports both errors.

## 5. Verification

1. Each branch: `npm run typecheck` and its targeted `npx vitest run <paths>` green.
2. Integration: merge W2–W6 onto W1's branch; full typecheck; full unit suite (environment-dependent suites
   may skip); `npm run bench -- --label after` and `--compare bench/results/baseline.json bench/results/after.json`.
3. Targets in §2 met or gaps documented.

## 6. Rollout

Single PR per workstream preferred for review; an integration branch `claude/10x-phase1` carries all of them
for the benchmark. Behavioural changes that could reduce recall (stricter block detection, heal floor, data
relevance) ship with env overrides to restore old behaviour for one release.

## 7. Risks

- Stricter success predicates climb the ladder more often → higher cost on some sites. Mitigated by the
  default budget cap and measured in the bench perf/live suites.
- Origin check on the bridge could break unusual extension setups → allowlist env and clear error.
- Egress policy breaks people crawling intranet sites on purpose → explicit opt-in flag.
- Hand-authored fixtures can overfit → keep W1 fixtures independent of W2–W4 tests; grow with real anonymised
  snapshots in Phase 2.

## 8. Phase 2 backlog

1. Learning loop: single-pass API learning in `hypercrawl_acquire`, request bodies/headers in templates,
   auto-generated extractors after agent/SoM/vision wins, capability memory keyed by path template.
2. Tool-surface diet: `HYPERCRAWL_TOOLSETS`, ~10 default tools, merged crawl/generate variants, CLI + skill.
3. Typed config schema generating `.env.example` and `doctor`; strip internal leftovers (Hermes naming,
   hyperscale refs, GHOST_ aliases).
4. Tenancy: RLS in request path, fail-closed tenant resolution, scoped keys, OAuth grants tied to keys, AAD +
   key rotation, verified DB TLS.
5. Scale: per-tenant quotas, shared session state or sticky routing, multi-stage Docker image.
6. Account-pool leasing, stealth derived from real browser version, PDF/Office extraction, aria-snapshot mode.
7. Live benchmark at scale (≥ 200 real anonymised snapshots) and a public results page.

## 9. Phase 1 results (2026-12-12)

All six workstreams merged on `claude/10x-phase1` without conflicts. Node 22: typecheck clean; bench gate PASS;
full suite 4,563 passed / 12 failed / 41 skipped (main: 4,225 / 10 / 41). Every failure also fails on main or
needs a real browser, except two Postgres-backed tests (`registry/src/executor.test.ts`,
`webhook-outcomes.test.ts`) that hit the 5 s timeout under full-suite load and pass in isolation.

| Bench metric | Baseline | After | Target |
| --- | --- | --- | --- |
| Block-detection accuracy | 71.4% | 88.1% | ≥ 95% (not met) |
| Block-detection false-positive rate | 60% | 25% | ≤ 3% (not met) |
| Data-intent correct verdicts | 54.2% | 100% | met |
| Data-intent irrelevant successes | 7 | 0 | 0, met |
| Extraction wrong values after redesign | 9 / 26 | 1 / 26 | 0 (1 left) |
| Extraction abstentions | 1 | 7 | expected trade-off |
| Toolgen bad selectors shipped | 14 / 34 | 0 | 0, met |
| Toolgen field recall | 66.7% | 66.7% | no regression, met |

Open items carried to Phase 2: the remaining block false positives (very short pages quoting challenge phrases;
an Imperva resource script on a normal page), one wrong heal (`pdp-price-changed`), egress policy for
non-browser fetches (sitemap, robots, API replay) and first-hop redirects, `toolgen/src/chain.ts` failover
latch, CLI `allowActions` defaults, Instagram pages that disable Puppeteer interception.
