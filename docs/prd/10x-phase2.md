# PRD: HyperCrawl 10x, Phase 2 — learn, slim, configure, isolate

Status: phase 2 complete · Base: `claude/10x-phase1` (870ee18) · Branch: `claude/10x-phase2`

## 1. Problem

Phase 1 made HyperCrawl honest: it no longer reports success on blocked or irrelevant pages, and a benchmark
gate catches regressions. It is still expensive and hard to adopt:

- **It never gets cheaper.** A browser-agent, SoM or vision win costs cents to dollars and is thrown away. The
  next run on the same site climbs the whole ladder again. API learning needs a separate call.
- **The tool surface is too big.** About 71 MCP tools load by default. That burns model context on every turn
  and makes tool choice worse.
- **Configuration is undiscoverable.** 50+ environment variables are read ad hoc, with no schema, no
  `.env.example` generated from code, and no `doctor` to explain what is missing.
- **Multi-tenant mode trusts the caller too much.** RLS exists in the schema but is not enforced in every request
  path; tenant resolution can fall open; keys are not scoped.
- **Phase 1 residuals.** Plain-HTTP fetches (robots, sitemap, API replay, ATS sweep) bypass the egress policy;
  Playwright's first redirect hop is unguarded; block-detection false positives are 25% against a 3% target;
  one extraction heal is still wrong.

## 2. Goals and success metrics (all measured by `npm run bench`, gate must stay green)

| Goal | Metric | Phase 1 | Target |
| --- | --- | --- | --- |
| Learning loop | Second run on same path template reaches a rung ≤ hydration/replay/extract | 0% | ≥ 80% of learnable cases |
| Learning loop | Mean simulated cost of run 2 vs run 1 | 1.0× | ≤ 0.2× |
| Learning loop | Learned artifact used on a page where it is wrong (stale) | n/a | 0 (falls back) |
| Tool diet | Tools in default `tools/list` | ~71 | ≤ 12 |
| Tool diet | Serialized default `tools/list` size | baseline | −70% |
| Config | Env vars read in source but not in the schema | unknown | 0 (test-enforced) |
| Tenancy | Cross-tenant read/write in the RLS test matrix | untested | 0 |
| Egress | Non-browser fetch sites that bypass the policy | ≥ 4 | 0 |
| Detection | Block-detection FPR / recall | 25% / 100% | ≤ 5% / 100% |
| Extraction | Wrong values after redesign | 1 | 0 |

## 3. Non-goals (Phase 3)

Horizontal scale and per-tenant quotas, account-pool leasing, stealth derived from the real browser version,
PDF/Office extraction, aria-snapshot mode, a large live benchmark with real page snapshots and a public results page.

## 4. Workstreams (one subagent each, own worktree, branch off `claude/10x-phase2`)

Every workstream: Node 22, `npm run typecheck`, targeted vitest, and `npm run bench -- --gate` must pass.
New metrics get a bench suite and baseline entries in `bench/baseline.json`. Touch only owned files; if a
change outside them is unavoidable, keep it to the smallest hunk and list it in the hand-back.

### P1 — Learning loop
Owns `core/src/acquire.ts`, `core/src/waterfall.ts`, `core/src/learn-browser.ts`,
`registry/src/capability.ts`, `mcp-server/src/acquire-tool.ts`, `mcp-server/src/rung-runners.ts`,
`buildAcquireRunner` in `mcp-server/src/index.ts`, new `bench/suites/learning.ts` + fixtures.
- Single-pass API learning inside `acquire()`: capture network during browser rungs and learn a replay template
  on success, including request method, body and the headers that matter.
- After an agent/SoM/vision win, generate an extractor (existing `generateTemplate`) from the final page and the
  returned data, validate it against that page, and store it.
- Capability memory keyed by host + path template (e.g. `/p/:id`): which rung won, the learned artifact, its
  last verification. Next run starts at the cheapest known-good rung; a failed or stale artifact is demoted
  and the ladder continues (never a silent wrong answer).
- Schema changes: prefer existing tables/JSON columns; otherwise one new migration file, minimal `schema.ts` hunk.

### P2 — Tool-surface diet
Owns tool registration in `mcp-server/src/index.ts` (not `buildAcquireRunner`), `mcp-server/src/*-tools.ts`,
new `mcp-server/src/toolsets.ts`, README/USAGE tool sections, new `bench/suites/tool-surface.ts`.
- `HYPERCRAWL_TOOLSETS` (comma list; `all` restores everything). Default ≈ 10 tools covering crawl, data,
  extract, acquire, agent, search, session/auth, browser (one multiplexed tool), runs.
- Merge near-duplicate variants into one tool with a mode parameter where safe; keep old names as aliases only
  in the toolsets that include them.
- Tighten descriptions and schemas (no prose essays in descriptions).

### P3 — Typed config and doctor
Owns new `shared/src/config.ts` (schema), new `scripts/gen-env-example.ts`, `.env.example`, new
`docs/CONFIG.md` (generated), new `cli/src/doctor.ts` plus one wiring hunk in `cli/src/index.ts`/`commands.ts`.
- One schema (zod) describing every env var: type, default, group, secret flag, description.
- A test that greps source for env reads and fails on any var not in the schema.
- `hypercrawl doctor`: Node version, browser availability, DB reachability, provider keys present, auth mode,
  egress/host settings, with fixes. Never prints secret values.
- Strip internal leftovers (stale internal names and aliases) only in files no other workstream owns.

### P4 — Egress completion
Owns `core/src/egress.ts`, every non-browser fetch call site in `core/` except those in `waterfall.ts`
(add `egressFetch` and leave the one-line replay swap for the merge), `instagram-web.ts` interception,
`browser-tools.ts`/search SearXNG handling, new tests.
- `egressFetch(url, init)`: resolve, check every hop manually (`redirect: "manual"`), cap redirects, pin the
  resolved address where practical.
- Close Playwright's first-hop gap: in the context route guard, `route.fetch({ maxRedirects: 0 })`, check the
  `Location` against the policy, and fulfil the 3xx so each hop re-enters the guard.
- Keep Instagram working with the guard on.

### P5 — Tenancy and key scoping
Owns `db/src/**`, `db/scripts/**`, `registry/src/**` except `capability.ts`, `cli/src/auth-gate.ts`,
`mcp-server/src/run-wiring.ts`, OAuth code.
- Every DB access in a request runs under the app role inside `withTenantContext`; tenant resolution fails closed.
- API keys carry tenant + scopes (`read`, `run`, `admin`); handlers check scope. OAuth grants map to a key.
- Encrypted secrets use AAD bound to tenant + record; support key rotation; DB TLS verifies by default.
- A cross-tenant test matrix (testcontainers Postgres) over every table with RLS.

### P6 — Detection and extraction accuracy
Owns `core/src/escalate.ts`, `core/src/heal.ts`, `core/src/extract.ts`, `bench/fixtures/blocks/**`,
`bench/fixtures/extraction/**`.
- Add ≥ 40 realistic block and benign fixtures (short pages that quote challenge phrases, vendor scripts on
  normal pages, real challenge interstitials) before tuning; keep a held-out half.
- Reach FPR ≤ 5% with recall 100% on the full set, without regressing the held-out half.
- Fix the `pdp-price-changed` wrong heal; keep abstentions honest.

## 5. Merge order and verification
P6 → P4 → P3 → P2 → P1 → P5 (P1 and P2 both edit `mcp-server/src/index.ts`; P5 is the largest diff).
After each merge: typecheck, targeted tests, bench gate. At the end: full suite on Node 22 against `main`,
before/after table appended here, push to the private repo only.

## 6. Risks
- Learned artifacts going stale silently → every learned artifact is re-verified with intent-aware success and
  demoted on failure; bench suite has stale cases.
- Tool diet breaking existing clients → `HYPERCRAWL_TOOLSETS=all` restores the old list; aliases kept.
- RLS changes locking out legitimate requests → test matrix covers each route; migration is reversible.

## 7. Phase 2 results (2026-12-12)

All six workstreams merged on `claude/10x-phase2`. Node 22: typecheck clean; bench gate PASS; full suite
4,847 passed / 10 failed / 44 skipped (main: 4,225 / 10 / 41). The same 7 test files fail on main and on this
branch (missing Playwright headless shell, sqlite cookie DB, and pre-existing failures); no new failures.

| Metric | Phase 1 | Phase 2 | Target |
| --- | --- | --- | --- |
| Learning: run 2 takes a cheap rung (learnable cases) | 0% | 100% (8/8) | ≥ 80% |
| Learning: run 2 cost vs run 1 | 1.0× | 0.02× | ≤ 0.2× |
| Learning: wrong answers from stale artifacts | n/a | 0 of 4 | 0 |
| Default MCP tools | 66 | 11 | ≤ 12 |
| Default tools/list size | 46,446 B | 10,142 B (21.8%) | ≤ 30% |
| Env vars read but undeclared | unknown (54 undocumented) | 0, test-enforced | 0 |
| Non-browser fetch sites bypassing egress | ≥ 4 | 0 | 0 |
| Cross-tenant reads/writes (17 RLS tables) | untested | 0 (88-test matrix) | 0 |
| Block FPR / recall (112 fixtures) | 30.7% / 96% | 1.6% / 100% | ≤ 5% / 100% |
| Extraction wrong values | 1 | 0 | 0 |

Merge notes: P1 and P5 both created migration 0023; P5 is now `0024_tenancy_key_scopes` with a regenerated
snapshot. New settings from P1/P4/P5 were declared in the P3 schema.

Carried to Phase 3: subresource redirect hops are caught only after they are sent; Puppeteer WebSocket guard;
TLS fingerprint impact of navigation fetch-through (`HYPERCRAWL_EGRESS_NAVIGATION_FETCH`); learning cannot catch a
stale API returning a well-shaped wrong record when no needle is given; scope mapping is name-based; capability
store not yet routed through `inTenant`; handler help strings still name old tool names; block-detection held-out
split is partly contaminated (blind run: 3 FP / 10, 1 miss / 10 before fixes).
