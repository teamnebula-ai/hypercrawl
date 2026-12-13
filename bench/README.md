# HyperCrawl bench

Offline, deterministic benchmark for accuracy, honesty and speed of the cheap
acquisition rungs. No network, browser, Docker or database; a full run takes a
few seconds.

## Running

```sh
npm run bench                                   # all offline suites, writes bench/results/latest.json
npm run bench -- --label after                  # writes bench/results/after.json
npm run bench -- --suite block-detection        # one suite (repeatable)
npm run bench -- --compare bench/results/baseline.json bench/results/after.json
npm run bench -- --gate                         # fail (exit 1) on regression vs bench/baseline.json
npm run bench -- --label baseline --write-baseline   # refresh the committed baseline
BENCH_LIVE=1 npm run bench -- --suite live      # opt-in live smoke check (never in CI)
```

A markdown summary (metrics plus failing fixtures) goes to stdout; the full
per-fixture JSON goes to `bench/results/<label>.json`. Only `baseline.json` is
committed there by default (`bench/results/.gitignore`); force-add other labels
when you want them in a PR.

CI runs `npm run ci:bench` (`scripts/ci/bench.sh`), which is
`npm run bench -- --label ci --gate`.

## Layout

```
bench/
  run.ts            CLI: run suites, write results, summary, --compare, --gate
  adapters.ts       the ONLY file that imports HyperCrawl internals (stable contracts)
  metrics.ts        gated metrics, direction and tolerance
  suites/*.ts       one file per suite
  lib/              fixture loaders, report rendering, helpers
  fixtures/         hand-authored corpus (see below)
  baseline.json     committed reference run used by --gate
```

When a workstream changes an internal signature, fix `adapters.ts`, nothing else.

## Suites and metrics

### 1. block-detection — `looksBlocked(html, status)`

Positive class = "blocked": the response is not the content that was requested
and the ladder should escalate (vendor challenges, auth walls, 403/429/503 with
normal-looking chrome). Negatives include false-positive traps: reCAPTCHA v3
badge, passed DataDome / PerimeterX / Akamai / Imperva / AWS WAF sensor scripts,
articles and docs that quote block messages, login pages.

| Metric | Definition |
| --- | --- |
| accuracy | (tp + tn) / fixtures |
| precision | tp / (tp + fp) |
| recall | tp / (tp + fn) |
| fpr | fp / (fp + tn) — normal pages wrongly escalated |

### 2. data-intent — `acquireData` → `normalizeWaterfall` → `succeeded`

`acquireData` runs with injected fake IO (`fetchHtml` returns the fixture; an
optional canned API replay). The result is normalized like the MCP rung runner
and judged by the intent-aware success predicate for `{kind:"data", needle}`.

| Metric | Definition |
| --- | --- |
| verdictCorrectRate | fixtures where the verdict matches gold (gold success additionally requires every `relevant` marker in the returned data) |
| irrelevantSuccess | rung claimed success but gold says it should not, or the returned data lacks the relevant record |
| missedSuccess | gold success, but the rung failed or returned the wrong records |
| noisyData | informational: success whose data still contains listed boilerplate records |

### 3. extraction-heal — `runExtractTool(tool, redesignedHtml)`

A tool generated against `original.html` (with fingerprints where the case says
so) runs against `redesigned.html`. Each field is scored:

| Outcome | Definition |
| --- | --- |
| correct | value(s) equal gold, or gold is `null` (field removed) and nothing was returned |
| wrong | something was returned that is not gold (confident garbage) |
| abstained | gold exists but the field was not returned |

Single-value fields must return exactly one value; multi-value fields the gold
list in order. Also reported: `netCorrect` (correct − wrong), `recall` (correct
over fields with a gold value), `recallWithFingerprint`, `removedFieldsFilled`.

### 4. toolgen-validity — `generateTemplate(input, fakeLlm)`

A canned `LlmClient` returns good, broken, over-broad, invalid, fenced and
truncated tool JSON. The first call gets `llmRaw`/`llmTools`; any later call
(a repair round-trip) gets `repairTools`, or the first answer again. Every
shipped selector (primary and fallbacks) is checked with cheerio against the
generation page.

| Metric | Definition |
| --- | --- |
| badSelectors | zeroMatch + overBroad |
| zeroMatch | shipped selectors matching no element (or invalid CSS) |
| overBroad | shipped selectors matching > 1 element for a single-value field |
| fieldRecall | gold fields whose shipped selector chain (primary, then fallbacks by confidence) yields the gold value — guards against "fixing" bad selectors by shipping nothing |

### 5. learning — `runDataAcquire` twice on one path template

Each case in `fixtures/learning/<name>/` runs the data front door on two pages of
the same host + path template (e.g. `/p/1001` then `/p/2002`), sharing one
in-memory capability memory. IO is fake: the render returns the fixture HTML and
its recorded XHR traffic, the API answers from a replay table, the DOM agent
returns canned data, and toolgen gets a canned model answer. Simulated costs:
render $0.002, replay $0.0002, agent $0.04, toolgen call $0.01. Categories:
`learnable` (run 2 should be cheap), `stale` (the site changed between runs; the
learned artifact must be demoted and the ladder must still answer correctly) and
`unlearnable` (nothing generalizable to learn).

| Metric | Definition |
| --- | --- |
| learnedRate | learnable cases whose run 2 is answered correctly by api-replay / hydration / extract |
| costRatio | Σ run-2 cost / Σ run-1 cost over learnable cases (target ≤ 0.2) |
| staleWrong | runs that claimed success with data lacking a gold marker (or succeeded where gold fails) — must be 0 |
| staleRecovered | stale cases whose run 2 still returned the correct data |
| run2CorrectRate | cases whose run 2 matches gold |
| unlearnableReplayed | informational: unlearnable cases answered by a learned rung on run 2 |

`case.json` = `{"note", "category", "llmTools"?: [...as toolgen], "api"?: [{"method","url","body"?,"status","response"}],
"runs": [{"url","html","needle"?,"captured"?: [CapturedResponse...],"agentData": {...}|null,"api"?: [...],"gold": {"success","relevant": [...]}} x2]}`.

### 6. perf

Per-call latency over the whole corpus (one warm-up pass, then
`BENCH_PERF_ITERATIONS`, default 30): p50/p95 ms and calls/s for
`htmlToMarkdown`, `extractEmbeddedData`, `looksBlocked`, `runExtractTool`.

### 6. tool-surface — `createServer` + `tools/list`

Builds the MCP server in-process (run tools wired with inert stubs; no network,
browser or database) and reads `tools/list` with the default `HYPERCRAWL_TOOLSETS`
and with `all`. Bytes are `JSON.stringify({tools})` of the list a client receives.

| Metric | Definition |
| --- | --- |
| defaultToolCount | tools listed by default (target ≤ 12) |
| defaultListBytes | size of the default list |
| defaultBytesRatio | defaultListBytes / the Phase 1 `all` size, 46446 bytes (target ≤ 0.30) |
| allToolCount | tools listed with `all` (Phase 1: 66) |
| allListBytes | size of the `all` list (informational) |
| phase1Missing | Phase 1 tool names (`packages/mcp-server/src/phase1-tool-names.json`) absent from `all` |
| targetsMet | 1 when both default targets hold |

### 8. documents — `extractDocument`, document routing, aria vs DOM `read_page`

Fixture documents (PDF with a table, a two-column PDF, a word-by-word PDF with
right-aligned numbers and an empty cell, an image-only PDF, DOCX, XLSX, PPTX) are
generated in-process from original content by
`packages/core/src/documents/__fixtures__/generate.ts`; each carries gold text, gold
tables, a reading order and a needle. Metrics: `recall.<format>` (lowest token recall
per format, target >= 0.95), `recallMin`, `spanRecall`, `tableCellAccuracy`,
`orderCorrect`, `scannedCorrect`, `metadataCorrect`, `capsRespected` (bytes, pages,
sheet rows/cols, chars, zip bomb, timeout), `crawlMarkdownOk` (a download-aborted
render routed to the document fetch), `needleFound` (data intent finds a needle inside
the document), and `ariaTokenRatio`: total aria `read_page` tokens over DOM
`read_page` tokens on six saved agent pages (target <= 0.5). The page texts are
captured from real Chromium by `bench/fixtures/documents/capture-aria.ts` into
`bench/fixtures/documents/aria/snapshots.json` (Chromium version recorded there); the
bench scores that file and never starts a browser. Re-run the capture after changing
the snapshot code.

### 7. live (opt-in)

Only with `BENCH_LIVE=1`. Plain `fetch` of a fixed URL list, then block detection
with the real status and the data waterfall. Reports status, tier, data success,
USD (0 for these rungs) and wall time. A smoke check, not a benchmark.

## The gate

`--gate` compares against `bench/baseline.json` using `bench/metrics.ts`. It
fails only when a gated metric moves in the wrong direction beyond tolerance,
so fixes always pass:

- accuracy metrics are deterministic and have zero tolerance, except block
  `recall`, which may drop by 0.05 (one of 22 blocked fixtures) as long as
  `accuracy` and `fpr` do not regress;
- extraction gates `wrong` (may not rise) and `netCorrect` (may not fall), so
  abstaining instead of a lucky guess is allowed;
- learning gates `learnedRate` (may not fall), `costRatio` (may rise by at most
  0.01), `staleWrong` (may not rise above 0) and `staleRecovered`;
- perf fails only on gross slowdowns: p50 > 10x baseline and > 2 ms slower;
- tool-surface fails when `targetsMet` drops, the default tool count rises, the
  default list grows by more than 1000 bytes, `all` loses a tool, or a Phase 1
  name goes missing;
- a suite that crashes reports no metrics, which fails the gate.

After an intended improvement lands, refresh the baseline
(`npm run bench -- --label baseline --write-baseline`) so the new level is held.

## Adding fixtures

Fixtures are hand-authored, anonymised HTML (no copied pages) and labelled with
the CORRECT behaviour, not what the code currently does. Keep them independent of
unit-test fixtures in `packages/`.

- **blocks**: `fixtures/blocks/{blocked,ok}/<name>.html` plus `<name>.json`:
  `{"status": 403, "label": "blocked", "split": "dev" | "heldout", "note": "..."}`.
  The label must match the directory. `split` defaults to `dev`: tune the
  detector on `dev` fixtures only; `heldout` fixtures measure generalisation and
  are reported (and gated) separately as `dev.*` / `heldout.*` metrics, plus
  `fprGap` (held-out FPR minus dev FPR).
- **data-intent**: `fixtures/data-intent/<name>.html` plus `<name>.json`:
  `{"url", "needle": "" | "...", "gold": {"success": bool, "relevant": ["marker"...], "boilerplate"?: [...]}, "replay"?: {"ok", "status", "data"}, "note"}`.
  `relevant` markers are strings that must appear in the returned data when the
  verdict is success.
- **extraction**: `fixtures/extraction/<name>/{original.html, redesigned.html, case.json}`.
  `case.json` = `{"url", "note", "split"?, "tool": ToolDef, "fields": {"<field>": {"single": bool, "gold": "..." | [...] | null}}}`.
  Selectors must match `original.html`. A stored fingerprint has the format
  `tagPath>textHash>landmark>position` (see `computeFingerprint` /
  `fingerprintString` in `packages/core/src/heal.ts`), computed from the first
  element the selector matches on the original page.
- **toolgen**: `fixtures/toolgen/<name>.html` plus `<name>.json`:
  `{"url", "note", "fields": {...as above}, "llmTools"?: [{"name", "selectors": {"<field>": {"primary", "fallbacks"?: [...]}}}], "llmRaw"?: "verbatim model output", "repairTools"?: [...]}`.

After adding fixtures, the baseline must be regenerated in the same change
(otherwise the gate compares different corpora).
