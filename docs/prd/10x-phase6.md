# 10x Phase 6: speed (fetch first everywhere, fail fast, no fixed overhead) and the repeat-visit benchmark

Status: in progress. Private repo only. Base: `claude/10x-phase5` at 71ff32b.
Evidence: `docs/prd/10x-phase5.md` (holdout look 2).

## Why

| Holdout look 2, Phase 5 branch | Number |
| --- | --- |
| Browser launched, whole run (crawl + data) | 282 of 294 page loads (96%) |
| Crawl call alone, dev: browser launched | 46% |
| Latency p50 / p95, whole run | 2.24 s / 21.8 s |
| Fetch-served crawl p50, dev | 0.74 s (includes a 250 ms throttle slot and a robots lookup) |
| Plain fetch + Readability p50 | 0.26 s |
| Learned-tool reuse on revisits | never measured (every experiment page ran on a fresh server) |

## Workstreams

| # | Workstream | Exit target (dev) |
| --- | --- | --- |
| F1 | **Fast path everywhere**: the data intent (`hypercrawl_acquire` / waterfall) tries the plain fetch + hydration / JSON-LD / verified-text before any browser; cut fixed per-request overhead (throttle slot on a host's first request, robots lookup cached per host, no duplicate fetch between crawl and acquire) | browser on ≤ 50% of page loads for the whole run; p50 ≤ 1.0 s whole run, fetch-served ≤ 0.4 s; gate PASS |
| F2 | **Fail fast**: hopeless pages (hard blocks, dead hosts, app shells that never fill, auth walls) end early with a clear code instead of running to the timeout; overall per-page budget | p95 ≤ 10 s whole run; success not lower (gate PASS) |
| F3 | **Repeat-visit benchmark**: 3–5 pages per dev site in sequence on one persistent server with the registry on; cost and correctness of visit 1 vs visits 2..n; reuse rate | numbers for every learned path that works without an LLM; LLM paths measured when a key is set |

Method as Phase 5: tests first, dev only, gate on every merge, holdout scored once at the end.

## Repeat-visit benchmark (F3)

Harness: `bench/exp/revisit.ts` (+ `revisit-discover.ts`). Pages of one site (same host and URL path template) are visited in order on **one persistent `hypercrawl-mcp` server** with the registry on (its own Postgres database `revisit`), calling `hypercrawl_acquire` (the data intent, the only entry that learns). The cold control visits the same pages each on a fresh server with the learned state (`capability_memory`, `registry_entries`) wiped before every visit. No LLM credential reaches the server (`arms.ts` strips them), so LLM calls and tokens are 0 by construction.

### Learning paths: what is stored, what triggers reuse, whether it needs a key

| Path | Stored | Reuse trigger on a later visit | LLM key |
| --- | --- | --- | --- |
| Single-pass API replay learning (`learnApiFromCaptured` in `acquire()` `learnFromWin`) | `capability_memory.artifact` (kind `api`: path-parameterised request + response shape + identity relations), and a registry API template (`onApiLearned`) | same host + `pathTemplateOf` key; `selectStartTier` starts at tier 1 and the waterfall's Layer 1 replays the request with no render; shape and identity are re-verified, a stale replay is demoted | **No** (learns from any non-replay win whose rendered page captured an XHR/fetch carrying the data) |
| Hydration / text-verified (waterfall layers 2, 2b) | nothing | none: every visit re-renders the page and re-parses it | No |
| Capability routing memory (`capability_memory` success/attempt counts) | per host + template: tier outcomes | start rung only; the cheapest rung is already tier 1, so it saves nothing for cheap sites (it matters after an expensive win) | No |
| Learned extractor (toolgen `generateTemplate` after an agent / SoM / vision win, tier 2) and registry extract tools (`hypercrawl_generate`, `hypercrawl_extract`, `runExtract`), self-healing selectors (`heal.ts`) | `capability_memory.artifact` (kind `extractor`), registry tool + `_ghost_meta` selectors | tier-2 rung runs the tool on the shared render; failure demotes it; heal repairs broken selectors | **Yes** (generation; the agent win that triggers it also needs a key) |
| API-replay response cache and extract cache (`cache.ts`) | in-process TTL map | same URL only (key includes URL), and **off by default** (`HYPERCRAWL_CACHE_TTL_MS` unset = 0) | No; not sibling pages, so not part of this benchmark |

### Dev result (2026-12-13, base b2dda54)

25 sites, 89 pages (24 same-pattern siblings from each site's own sitemap, robots honoured, at most 8 requests per site), 3-5 pages per site; each site run warm then cold, 1.5 s between visits, 0 errors, the 5 pages per site cap never exceeded. Plans and raw rows stay outside the repo (`~/Stash/hypercrawl-exp/revisit/`).

| | visit 1 (warm, n=25) | visits 2..n (warm, n=64) | visits 2..n excluding the one reuse site (n=61) | cold control (n=89) |
| --- | --- | --- | --- | --- |
| median latency (call only) | 1.26 s | 0.74 s | 0.79 s | 1.11 s |
| median browser-seconds | 0.92 | 0.73 | 0.75 | 0.66 |
| reuse rate (answered by a learned artifact) | 0% | **5% (3 visits, 1 site of 25)** | 0% | 0% |
| gold data task correct | 18/20 | 29/31 | | 47/51 (warm 47/51: identical, no page differs) |
| weak signal (sibling pages, non-empty data) | | 29/33 | | |

The one site that learned: a storefront whose product pages load their record from a JSON endpoint. Visit 1 hydrated and learned the replay (2.26 s, 1.9 browser-s); visits 2-4 were pure API replays (0.09-0.13 s, answer 14 KB, gold-correct where gold exists; the same pages cold: 1.7-1.9 s each). That is the claim holding: about 17x faster, no render. In the 24 other sites **nothing was learned or reused**.

What explains the rest:

1. **Hydration and text-verified wins store nothing.** 74 of 89 warm visits were won by hydration (HTML-embedded JSON), 3 by text-verified; their data is in the page itself, so there is no XHR to replay and no artifact. Every one of those visits renders the page again. "Learn a site once" has no representation for "this site's data is embedded in its HTML, fetch plain HTML next time"; that is exactly what F1 (fetch-first) must provide.
2. **Warm-process effect, not learning.** Visits 2..n without any reuse are still about 25% faster than cold (0.79 vs 1.05 s): the first call on a fresh server pays lazy browser and module start-up. Do not read the overall "visits 2..n" latency as learning.
3. **Browser-seconds in a warm server include an idle pooled Chromium.** The replay visits show 0.1 browser-s with a 0.11 s call: a browser process existed under the server, not that it rendered.
4. 9 of 89 warm visits (and the same 9 cold) were blocked outcomes with no data: needle-less pages whose cheap rungs failed (job boards with client-rendered data, an article with a different needle form). The agent rung errors and the vision rung reports "ANTHROPIC_API_KEY is required", at 0 cost; with a key these are where the paid path would run.

### Findings (reported, not fixed)

- `pathTemplateOf` keeps a single-word last segment literal (`/products/mojave` stays `/products/mojave`, `/products/red-shirt` becomes `/products/:slug`), so single-word slugs never share capability memory or a learned replay with siblings.
- One site learned a replay on a needle-less sibling visit (a visit-3 `learned.api = true`) that the next sibling did not use, and a re-run did not learn it again. Not reproduced deterministically; a replay learned from data overlap with no needle is the likely source of non-generalising or noisy artifacts.
- Cold-start cost per fresh server is about 1.1 s (process start + MCP handshake), outside the latency figures above.

### Commands

```bash
npx tsx bench/exp/revisit.ts plan --gold ~/Stash/hypercrawl-exp/dev/gold.json --out <plan.json>      # sites + sitemap siblings, <= 25 x <= 5
sh bench/exp/setup-arm-db.sh "$PWD" postgres://hc@127.0.0.1:54329/revisit                             # once, empty database `revisit`
npx tsx bench/exp/revisit.ts run --plan <plan.json> --out <dir> [--only <site substr>] [--no-cold]   # warm then cold, writes visits.jsonl, summary.json, report.md
npx tsx bench/exp/revisit.ts report --out <dir>
```

### Not measured without an LLM key, and how to measure it

Toolgen extract tools (`hypercrawl_generate`, the tier-2 learned-extractor rung and `hypercrawl_extract`), the extractor learned after an agent / SoM / vision win, self-healing of those tools, and the paid rungs themselves (the first visit on pages no cheap rung reads, 9 of 89 here). Once `ANTHROPIC_API_KEY` is set in the environment:

```bash
ANTHROPIC_API_KEY=... npx tsx bench/exp/revisit.ts run --plan <plan.json> --out <dir>-llm --allow-llm --max-usd 0.25
```

`--allow-llm` returns only the Anthropic key to the server environment; LLM-rung counts and USD per visit come from each outcome's ledger (the outcome has no token counts, so `llmTokens` stays 0). Same-URL caches (`HYPERCRAWL_CACHE_TTL_MS`) are not covered by this plan.
