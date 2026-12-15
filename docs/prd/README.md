# HyperCrawl 10x: where to start

This folder holds the plan and results for each phase of the 10x work, in order. Each plan was written before its work began and states its targets in advance. Each plan ends with a results section that gives sample sizes and 95% confidence intervals.

## Latest measured result (Phase 9, holdout3)

holdout3 is 299 pages from 198 sites. They were sampled fresh with no host overlap with earlier sets, sealed, and opened once. Arms ran in the same window. Units are read and data tasks (n = 390).

| | Original release | Phase 8 | Phase 9 | Phase 9 − Phase 8 [95% CI] |
| --- | --- | --- | --- | --- |
| Page-task success | 65.1% | 92.6% | 93.1% | +0.5 pts [−0.5, +1.6] |
| Confidently wrong | 4.4% | 3.1% | 2.3% | −0.8 pts [−1.8, +0.0] |

- **Phase 9 missed its target.** It aimed for +1.5 pts with the lower bound above 0. The confidently wrong rate passed non-inferiority.
- **Against the original release (descriptive):** +27.9 pts [+22.1, +33.8].
- **Readability:** 74.4% success.

Details are in [10x-phase9-plan.md §8](10x-phase9-plan.md) and [docs/results](../results/README.md). The Phase 8 result on holdout2 (+1.3 pts [+0.2, +2.7]) is in [10x-phase8-plan.md §8](10x-phase8-plan.md).

## Phases

| Phase | Document | Theme |
| --- | --- | --- |
| 1 | [10x-phase1.md](10x-phase1.md) | Honest results, safe surface, measured performance |
| 2 | [10x-phase2.md](10x-phase2.md) | Learn, slim, configure, isolate |
| 3 | [10x-phase3.md](10x-phase3.md) | Scale, fidelity, documents, real-world proof |
| 4 | [10x-phase4.md](10x-phase4.md) | Real-page gaps (embedded data, interstitials, late SPA requests), trustworthy measurement, documents |
| 5 | [10x-phase5.md](10x-phase5.md), [experiment design](10x-phase5-experiment.md), [fetch first](10x-phase5-fetch-first.md) | Fetch first, verified data, the confident-wrong gate, and the first holdout experiment |
| 6 | [10x-phase6.md](10x-phase6.md), [F4](10x-phase6-f4.md) | Speed and the repeat-visit benchmark |
| 7 | [10x-phase7-plan.md](10x-phase7-plan.md) | Decision-first HyperCrawl |
| 8 | [10x-phase8-plan.md](10x-phase8-plan.md) | Trust before speed |
| 9 | [10x-phase9-plan.md](10x-phase9-plan.md) | The pages we still lose (missed its holdout target; no regression) |

## How results are measured

- **Code:** the harness lives in `bench/exp/`:
  - sampling (`sample.ts`);
  - labelling (`label-llm.ts`);
  - live runs (`live-run.ts`);
  - scoring (`score.ts`);
  - analysis (`analyze.ts`);
  - gates (`gate-all.ts`, `gate-merge.ts`).
- **Data and run results:** kept outside the repo.
- **Holdout looks:** every holdout look is recorded in `bench/holdout-ledger.json`.
