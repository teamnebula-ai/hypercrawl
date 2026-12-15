# Results and how to check them

Every number in the top-level README comes from one of the runs below. Each run has:
- the exact code versions compared;
- the page set, with the SHA-256 of its label file;
- the analysis output, verbatim.

The page HTML and per-page rows stay out of the repo. They are copies of other people's sites, and publishing the sealed test sets would let future versions be tuned on them.

## The runs

| Date | What | Pages | Report |
| --- | --- | --- | --- |
| 2026-12-14 | **Phase 8 vs Phase 7 on unseen pages** (holdout2), with Readability | 297 pages, 193 hosts | [summary](#phase-8-on-unseen-pages-holdout2) · [full output](2026-12-14-phase8-holdout2.report.md) |
| 2026-12-14 | **Original release vs today** on the development set, with Readability | 272 pages, 180 hosts | [summary](#original-release-vs-today-dev-set) · [full output](2026-12-14-original-vs-today-dev.report.md) |
| 2026-12-15 | **Phase 9 vs Phase 8 on unseen pages** (holdout3), with **the original release** and Readability | 299 pages, 198 hosts | [summary](#phase-9-on-unseen-pages-holdout3) · [full output](2026-12-15-phase9-holdout3.report.md) |

## Page sets

| Set | Use | Pages / hosts | Label file SHA-256 | Times opened |
| --- | --- | --- | --- | --- |
| dev | Tuning. Looked at freely. | 272 / 180 | `16c38a8b19bf182c64bde79630ba9e1d2ed7ca13d311b2ec08646d9078d1462a` | many (by design) |
| holdout | First sealed set (Phase 5) | 294 | not recorded here | 6, during Phases 5 and 7. **Retired**: it is no longer a clean test |
| holdout2 | Sealed set for Phase 8, seed 808 | 297 / 193 | `5f4098d8849d3821f679e68b80e82090a805f0b36ded89e6ba74747d051405df` | 1 |
| holdout3 | Sealed set for Phase 9, seed 909, no host overlap with earlier sets | 299 / 198 | `8f0eeef02c21dd599b1cd88913f2ffc212602b60701c391d9732110143ccfcf7` | 1 |

- **Times opened** comes from [`bench/holdout-ledger.json`](../../bench/holdout-ledger.json). `bench/exp/analyze.ts` writes one entry every time a sealed set is scored, and refuses to score one without `HYPERCRAWL_EXP_HOLDOUT=1`.
- **How the sealed sets were built:**
  1. pages were sampled at random from the Tranco top-1M list (`bench/exp/sample.ts`, fixed seed);
  2. their HTML was captured once;
  3. they were labelled by an LLM (Haiku labels, Sonnet settles disagreements; `bench/exp/label-llm.ts`);
  4. the set was sealed before the code under test was final.
- **What the hash is for:** anyone given the label file later can check that it hashes to the value above, so the labels can't be changed after the fact.

## How each run works

- **Same pages, same time.** All arms read the same pages in one window, interleaved, at concurrency 6 (`bench/exp/live-run.ts`). Each HyperCrawl arm runs from its own git worktree and database.
- **Tasks:**
  - **read:** is the main text right?
  - **data:** is the requested value returned and claimed?
  - **block:** is the page correctly called blocked or open?

  A unit is one page-task. "Confidently wrong" means the arm claimed success and was wrong.
- **Statistics:** differences carry 95% confidence intervals from a bootstrap that resamples whole hosts (10,000 resamples). A "better" claim needs the interval to exclude zero. The primary hypotheses and margins were written down in the phase plan before each run.
- **Readability** (Mozilla's article extractor) is a fixed reference point. It has no block or data mode, so it is compared on read and data tasks only.

## Phase 8 on unseen pages (holdout2)

Arms:
- **A:** Phase 7 head, `c2eeb94ab9a518f2539a961594e37d32ccfcde38`;
- **B:** Phase 8, `d8442dd5344fe14fff4427a27e971d06dc73033d`;
- **C:** Readability;
- **D:** Phase 8 without its F1 change, `30f70ad3d4320e71ee0b3027cd3a07583a84e1c6`.

One round, 2026-12-14 22:33–23:03 UTC.

Units are read and data tasks: 400 page-tasks.

| | Phase 7 | **Phase 8** | Readability |
| --- | --- | --- | --- |
| Tasks done correctly | 91.3% | **92.5%** | 74.0% |
| Confidently wrong | 4.0% | **3.0%** | 11.3% |

- **Phase 8 vs Phase 7:**
  - tasks: +1.3 pts (95% CI +0.2 to +2.7);
  - confidently wrong: −1.0 pts (95% CI −2.4 to +0.0).
- **Phase 8 vs Readability:**
  - tasks: +18.5 pts (95% CI +13.4 to +23.9);
  - confidently wrong: −8.3 pts (95% CI −11.7 to −4.8).

Plan and verdicts: [`docs/prd/10x-phase8-plan.md`](../prd/10x-phase8-plan.md) §8.

## Original release vs today (dev set)

Arms:
- **A:** the original open-source release, `86022c41f7ee8198fe17a8b534d4822f4b7bc964`;
- **B:** today's code, `ff72033474a60808df9b2e421294708224bd27c5`;
- **C:** Readability.

One round, 2026-12-15 02:57–03:53 UTC. 816 rows, 35 errors, which count as wrong. Units are read, data and block tasks: 619 page-tasks.

| | Original | **Today** | Difference (95% CI) |
| --- | --- | --- | --- |
| Tasks done correctly | 69.5% | **86.4%** | +17.0 pts (+13.5 to +20.4) |
| Data tasks | 46.2% | **93.5%** | +47.3 pts (+38.0 to +56.6) |
| Read tasks | 86.5% | **89.9%** | +3.4 pts (+1.1 to +6.4) |
| Block tasks | 74.3% | **79.0%** | +4.7 pts (+0.4 to +9.4) |
| Confidently wrong | 11.3% | **8.6%** | −2.7 pts (−5.0 to −0.8) |
| Median time per page | 22.0 s | **2.2 s** | |
| Browser time, all pages | 7,153 s | **568 s** | |

**Caveat:** these are the pages today's code was tuned on, so this comparison favours it. Use the unseen-page runs for an unbiased estimate. The holdout3 run below repeats this comparison on unseen pages.

## Phase 9 on unseen pages (holdout3)

Arms:
- **A:** Phase 8 head, `3ccd6a781e25a18a460922afe93f2943e625e179`;
- **B:** Phase 9, `4e831f408d9246556dbbf24fbb9f61f9238ac2e2`;
- **C:** Readability;
- **D:** the original release, `86022c41f7ee8198fe17a8b534d4822f4b7bc964`.

One round, 2026-12-15 06:33–07:22 UTC. Units are read and data tasks: 390 page-tasks. The arms and the analysis command were [pinned](../prd/10x-phase9-plan.md) before collection.

| | Original release | Phase 8 | **Phase 9** | Readability |
| --- | --- | --- | --- | --- |
| Tasks done correctly | 65.1% | 92.6% | **93.1%** | 74.4% |
| Data | 44.2% | 89.4% | **90.5%** | 79.4% |
| Read | 86.9% | 95.8% | **95.8%** | 69.1% |
| Confidently wrong | 4.4% | 3.1% | **2.3%** | 12.6% |
| Median / p95 time per page | 5.0 s / 66.0 s | 1.6 s / 10.1 s | **1.6 s / 10.1 s** | 0.3 s / 1.3 s |
| Browser time, all pages | 4,901 s | 559 s | **563 s** | 0 |

- **Phase 9 vs Phase 8 (the pre-registered test):**
  - tasks: +0.5 pts (95% CI −0.5 to +1.6). The target was +1.5 pts with the lower bound above 0, so **Phase 9 missed its target**;
  - confidently wrong: −0.8 pts (95% CI −1.8 to +0.0). Non-inferiority passed.
- **Today vs the original release (descriptive):**
  - tasks: +27.9 pts (95% CI +22.1 to +33.8);
  - data: +46.2 pts (95% CI +36.9 to +55.3);
  - read: +8.9 pts (95% CI +3.6 to +15.1);
  - confidently wrong: −2.1 pts (95% CI −4.3 to +0.0).
- **Today vs Readability:** +18.7 pts (95% CI +13.1 to +24.5).

## Re-running a comparison

You need two git worktrees, two empty Postgres databases and Chromium. With your own page list and labels:

```bash
# 1. labels for your pages (needs an Anthropic key in the environment; capped spend)
npx tsx bench/exp/label-llm.ts --corpus <corpus> --split dev --out gold.json --max-usd 5
# 2. run both versions and Readability on the same pages, at the same time
npx tsx bench/exp/live-run.ts --gold gold.json --round 1 --out live \
  --arms A-main,B-branch,C-readability --arm-a-root <worktree of version A> \
  --db-a <postgres url> --db-b <postgres url> --concurrency 6
# 3. score it
npx tsx bench/exp/analyze.ts --gold gold.json --live live --out report
```

[`docs/benchmark.md`](../benchmark.md) covers capture, the offline bench and the gate.
