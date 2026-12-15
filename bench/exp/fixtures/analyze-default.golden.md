# Phase 5 experiment report

Tasks forming units: block, read, data, extract. Bootstrap: 10000 resamples by host, seed 20261213. A task counts as solved when solved in more than half of the rounds present.

## H1: B-branch vs A-main (primary: page-task success, majority of rounds)

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main -> B-branch | 40 | 0 | 75.0% | 100.0% | +25.0 pts | [+10.0 pts, +40.0 pts] | 10/0 | 0.0020 | 0.0059 |

Verdict: **better** (claim "better" only if the CI excludes 0). Ship-rule lower bound > -1 pt: yes.

## H2: confident-wrong rate, B-branch vs A-main

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main -> B-branch | 40 | 0 | 25.0% | 0.0% | -25.0 pts | [-40.0 pts, -10.0 pts] | 0/10 | 0.0020 | n/a |

Non-inferiority margin +0.5 pts on the upper CI bound of B - A: **non-inferior** (upper bound -10.0 pts).

## Descriptive comparisons vs C-readability (success)

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C-readability -> B-branch | 0 | 40 | n/a | n/a | n/a | n/a | 0/0 | 1.0000 | 1.0000 |
| C-readability -> A-main | 0 | 40 | n/a | n/a | n/a | n/a | 0/0 | 1.0000 | 1.0000 |

Confident-wrong rate:

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C-readability -> B-branch | 0 | 40 | n/a | n/a | n/a | n/a | 0/0 | 1.0000 | n/a |
| C-readability -> A-main | 0 | 40 | n/a | n/a | n/a | n/a | 0/0 | 1.0000 | n/a |

### Per task (directional)

| Group | Units | A-main | B-branch | C-readability | B - A | 95% CI | Paired n |
| --- | --- | --- | --- | --- | --- | --- | --- |
| block | 20 | 100.0% (20/20) | 100.0% (20/20) | - | +0.0 pts | [+0.0 pts, +0.0 pts] | 20 |
| data | 20 | 50.0% (10/20) | 100.0% (20/20) | - | +50.0 pts | [+20.0 pts, +80.0 pts] | 20 |

## Needle returned (secondary data metric, descriptive)

Needle anywhere in the data payload or the markdown, majority of rounds, over data tasks whose gold expects success. Unlike the primary data task, this ignores whether the arm claimed data success.

| Arm | n | Returned | Rate |
| --- | --- | --- | --- |
| A-main | 20 | 10 | 50.0% |
| B-branch | 20 | 20 | 100.0% |

### Per stratum (directional)

| Group | Units | A-main | B-branch | C-readability | B - A | 95% CI | Paired n |
| --- | --- | --- | --- | --- | --- | --- | --- |
| article | 20 | 50.0% (10/20) | 100.0% (20/20) | - | +50.0 pts | [+50.0 pts, +50.0 pts] | 20 |
| product | 20 | 100.0% (20/20) | 100.0% (20/20) | - | +0.0 pts | [+0.0 pts, +0.0 pts] | 20 |

## Latency, cost, reliability

| Arm | Rows | Latency p50 (ms) | Latency p95 (ms) | Browser-seconds | Browser-s per solved task-round | Error rate | Timeout rate | Flaky units | Confident-wrong units | Confident-wrong per task-round |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main | 60 | 200 | 300 | 60.0 | 0.67 | 0.0% | 0.0% | 0/40 (0.0%) | 10/40 (25.0%) | 25.0% |
| B-branch | 60 | 52 | 53 | 120.0 | 1.00 | 0.0% | 0.0% | 0/40 (0.0%) | 0/40 (0.0%) | 0.0% |

Errors and timeouts count as wrong. Latency is over all rows (arm x page x round).

## Page-level success and extract

| Arm | Pages (all scored tasks correct) | Extract fields correct / wrong / abstained | Boilerplate present (read) |
| --- | --- | --- | --- |
| A-main | 50.0% (10/20) | 0 / 0 / 0 | n/a |
| B-branch | 100.0% (20/20) | 0 / 0 / 0 | n/a |

## Rounds present

- A-main: rounds 1, 2, 3; rows per round 1:20, 2:20, 3:20
- B-branch: rounds 1, 2, 3; rows per round 1:20, 2:20, 3:20
- No cut-short rounds recorded in meta.

## Gold coverage

Pages in gold: 20

| Task | Scored | Excluded | No status/body | Exclusion reasons |
| --- | --- | --- | --- | --- |
| block | 20 | 0 | 0 | - |
| read | 0 | 20 | 0 | excluded:ambiguous: 20 |
| data | 20 | 0 | 0 | - |
| extract | 0 | 0 | 20 | - |
