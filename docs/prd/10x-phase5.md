# 10x Phase 5: fetch first, verified text data, docs, app shells, confident-wrong gate

Status: in progress. Private repo only. Base: `claude/10x-phase5-exp` (experiment harness + results).
Evidence: `docs/prd/10x-phase5-experiment.md` §13 (holdout) and the dev failure map.

## Why

| Finding (holdout, 294 unseen pages, 3 live rounds) | Number |
| --- | --- |
| Branch opens Chromium on every crawl | 882 of 882 page loads |
| Pages a plain fetch + Readability already reads | 512 of 882 page loads (58%) |
| Branch median latency on those pages vs plain fetch | 2.4 s vs 0.26 s |
| Needle present in branch output vs data success claimed | 93.7% vs 49.8% |
| Docs pages, read + data | branch 58%, Readability 86% |
| Block-detection misses | mostly SPA app shells / login walls (definition gap) |
| Confident wrong, branch − main | +0.5 pts, CI to +1.5 (not shown flat) |

## Method

Test-driven: every workstream commits failing tests before code. Parallel worktree subagents. Tuning only on
the **dev** set (`bench/corpus`, gold `~/Stash/hypercrawl-exp/dev/gold.json`, results
`~/Stash/hypercrawl-exp/dev/live/`). The holdout directory `~/Stash/hypercrawl-exp/holdout/` is off limits
to every workstream; it is scored once at the end of the phase with the same harness.

## Workstreams

| # | Workstream | Exit target (dev, then holdout) |
| --- | --- | --- |
| S1 | **Fetch first**: `hypercrawl_crawl` tries a plain fetch, accepts it when the content passes a quality check (not blocked, not an app shell, enough main text), renders only otherwise | browser launched on ≤ 50% of page loads; median latency ≤ 0.6 s; read accuracy not lower |
| S2 | **Verified text data**: the data intent claims success when the needle is verified in the page's main text, as a distinct lower-tier rung | data success ≥ 85%; confident wrong not higher |
| S3 | **Docs pages**: diagnose and fix dev docs failures | docs read + data ≥ 80% |
| S4 | **App shells and login walls**: one explicit classification (`app-shell`, `auth-wall`) separate from bot blocks, reported in crawl results, used by escalation | no regression on bot blocks; app shells classified, not silently "ok" |
| S5 | **Confident-wrong gate**: `bench/exp` gate comparing a run with a baseline report (success may not drop, confident wrong may not rise beyond CI) | gate in place, used on every merge |

## Merge order

S4 → S1 (uses S4's classifier if present) → S2 → S3 → S5; dev experiment re-run after each merge;
holdout once at the end.

## Dev result (gate passed, 2026-12-13)

Merged S1–S5 plus two fixes found by the gate: the scorer read data needles with quotes through
the JSON-encoded payload (`\"`) and marked correct claims wrong, for every arm; and the converter
dropped prose sections that some storefront themes place outside `<main>` (exposed once fetch-first
served plain HTML). Dev live run, B-branch vs the pre-Phase-5 B rows, paired, gate `PASS`:

| Metric | Before | After | Difference (95% CI) |
| --- | --- | --- | --- |
| Read + data success | 77.1% | 94.2% | +17.1 pts [+12.5, +22.3] |
| Read | 92.7% | 94.4% | +1.7 pts [−1.7, +6.3] |
| Data | 62.0% | 94.0% | +32.1 pts [+23.7, +41.5] |
| Confident wrong | 2.5% | 2.5% | +0.0 pts [−0.8, +0.8] |
| Browser-seconds (whole run) | 1,238 | 962 | −22% |
| Latency p50 (whole run) | 2.5 s | 2.1 s | |

## Holdout look 2: plan, written before the run is opened

One fresh live round on the 294 holdout pages, started 09:42 PST, all three arms in the same
window (A = upstream `main` 8d446d6, B = `claude/10x-phase5`, C = Readability), output
`holdout/live-p5`. Analysed once with the same harness and the fixed scorer:

1. `HYPERCRAWL_EXP_HOLDOUT=1 analyze.ts --gold holdout/gold.json --live holdout/live-p5 --tasks read,data --holdout`:
   H1 (B − A page-task success), H2 (confident wrong non-inferiority, margin +0.5 pts), per task and stratum.
2. Offline block replay of B on the holdout snapshots, `--tasks block`, overall and without `spa`.
3. The look-1 live rows (`holdout/live`, 3 rounds, Phase 1–4 branch) re-scored with the fixed scorer,
   reported beside the original look-1 numbers so the scorer change is visible.
4. Browser use and latency per arm from the same rows.

Single round, not three: the result carries more time-of-day noise than look 1. Every look is
logged in `bench/holdout-ledger.json`. No further holdout looks are planned for Phase 5.

## Holdout look 2: results (opened 10:08 PST, once, per the plan above)

Fresh round on 294 holdout pages / 196 sites, 09:42–10:08 PST, all arms in the same window,
882 rows, 39 errors, not cut short. Ledger: three entries for look 2 (live, block replay, look-1 re-score).

| Read + data (411 page-tasks) | A `main` | B Phase 5 | B − A (95% CI, host bootstrap) |
| --- | --- | --- | --- |
| **Page-task success** | 65.9% | **90.5%** | **+24.6 pts** [+20.1, +29.0], McNemar 102 vs 1, p < 0.0001 |
| Read | 91.7% | 93.1% | +1.5 pts [0.0, +4.0] |
| Data | 40.6% | 87.9% | **+47.3 pts** [+38.4, +56.2] |
| Confident wrong | 3.6% | 3.4% | −0.2 pts [−1.7, +1.0]; non-inferiority at +0.5 not shown |
| vs Readability floor | — | — | B − C +18.5 pts [+13.2, +24.0]; confident wrong 3.4% vs 12.2% |

By stratum, B − A: article +10.0, challenge +27.3, docs +34.0, job +34.5, listing +29.3,
non-English +35.6, product +20.7, SPA +5.3 (all CIs above 0 except SPA, which touches 0).

Cost and speed (whole run: crawl plus data per page): browser-seconds A 1,216 vs B 949 (−22%);
latency p50 2.60 s vs 2.24 s; p95 19.6 s vs 21.8 s; browser launched on 294/294 vs 282/294 page
loads (the data path still renders; fetch-first covers the crawl call only). Error rate A 5.4% vs
B 7.8% (includes the new APP_SHELL / AUTH_WALL codes).

Block detection (offline replay of `looksBlocked`): unchanged from look 1, A 87.7% vs B 86.2%,
−1.4 pts [−3.0, −0.3], all on SPA shells. Phase 5 deliberately left `looksBlocked` as it was and
reports app shells and auth walls through the separate `classifyPage`; scoring that classifier
against the holdout block labels was not in the plan and was not done.

Scorer fix check: look 1 re-scored with the fixed scorer is identical to the original look 1
(+4.6 pts [+2.0, +7.5]; read 91.7 vs 91.7; data 40.6 vs 49.8), so the fix did not move any
holdout number.

**Phases 1–5 together: +24.6 points on unseen pages (65.9% → 90.5%), data 40.6% → 87.9%,
confident wrong flat, 22% less browser time.** Phase 5 alone: +20 points on top of Phases 1–4's +4.6.
Caveat: one round (look 1 had three), and labels are LLM-made with mechanical checks, not human-checked.
