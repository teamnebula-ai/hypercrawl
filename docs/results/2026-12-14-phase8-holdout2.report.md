# Analysis output (bench/exp/analyze.ts), verbatim

Tasks forming units: read, data. Bootstrap: 10000 resamples by host, seed 20261213. A task counts as solved when solved in more than half of the rounds present.

Compared pairs (baseline -> arm), all from this one analysis: A-main -> B-branch; A-main -> D-variant; D-variant -> B-branch. Holm p adjusts over every pair's H1 and the descriptive C comparisons.

## H1: B-branch vs A-main (primary: page-task success, majority of rounds)

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main -> B-branch | 400 | 0 | 91.3% | 92.5% | +1.3 pts | [+0.2 pts, +2.7 pts] | 5/0 | 0.0625 | 0.1875 |

Verdict: **better** (claim "better" only if the CI excludes 0). Ship-rule lower bound > -1 pt: yes.

## H2: confident-wrong rate, B-branch vs A-main

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main -> B-branch | 400 | 0 | 4.0% | 3.0% | -1.0 pts | [-2.4 pts, +0.0 pts] | 0/4 | 0.1250 | n/a |

Non-inferiority margin +0.5 pts on the upper CI bound of B - A: **non-inferior** (upper bound +0.0 pts).

## H1: D-variant vs A-main (primary: page-task success, majority of rounds)

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main -> D-variant | 400 | 0 | 91.3% | 92.3% | +1.0 pts | [+0.0 pts, +2.4 pts] | 4/0 | 0.1250 | 0.2500 |

Verdict: **no significant difference** (claim "better" only if the CI excludes 0). Ship-rule lower bound > -1 pt: yes.

## H2: confident-wrong rate, D-variant vs A-main

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main -> D-variant | 400 | 0 | 4.0% | 3.0% | -1.0 pts | [-2.4 pts, +0.0 pts] | 0/4 | 0.1250 | n/a |

Non-inferiority margin +0.5 pts on the upper CI bound of D - A: **non-inferior** (upper bound +0.0 pts).

## H1: B-branch vs D-variant (primary: page-task success, majority of rounds)

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D-variant -> B-branch | 400 | 0 | 92.3% | 92.5% | +0.3 pts | [+0.0 pts, +0.8 pts] | 1/0 | 1.0000 | 1.0000 |

Verdict: **no significant difference** (claim "better" only if the CI excludes 0). Ship-rule lower bound > -1 pt: yes.

## H2: confident-wrong rate, B-branch vs D-variant

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D-variant -> B-branch | 400 | 0 | 3.0% | 3.0% | +0.0 pts | [+0.0 pts, +0.0 pts] | 0/0 | 1.0000 | n/a |

Non-inferiority margin +0.5 pts on the upper CI bound of B - D: **non-inferior** (upper bound +0.0 pts).

## Descriptive comparisons vs C-readability (success)

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C-readability -> B-branch | 400 | 0 | 74.0% | 92.5% | +18.5 pts | [+13.4 pts, +23.9 pts] | 86/12 | <0.0001 | <0.0001 |
| C-readability -> A-main | 400 | 0 | 74.0% | 91.3% | +17.3 pts | [+11.8 pts, +22.8 pts] | 83/14 | <0.0001 | <0.0001 |
| C-readability -> D-variant | 400 | 0 | 74.0% | 92.3% | +18.3 pts | [+13.1 pts, +23.6 pts] | 85/12 | <0.0001 | <0.0001 |

Confident-wrong rate:

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C-readability -> B-branch | 400 | 0 | 11.3% | 3.0% | -8.3 pts | [-11.7 pts, -4.8 pts] | 5/38 | <0.0001 | n/a |
| C-readability -> A-main | 400 | 0 | 11.3% | 4.0% | -7.2 pts | [-10.8 pts, -3.7 pts] | 7/36 | <0.0001 | n/a |
| C-readability -> D-variant | 400 | 0 | 11.3% | 3.0% | -8.3 pts | [-11.7 pts, -4.8 pts] | 5/38 | <0.0001 | n/a |

### Per task (directional)

| Group | Units | A-main | B-branch | C-readability | D-variant | B - A | 95% CI | Paired n | D - A | 95% CI | Paired n | B - D | 95% CI | Paired n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| read | 198 | 92.4% (183/198) | 94.9% (188/198) | 67.7% (134/198) | 94.4% (187/198) | +2.5 pts | [+0.5 pts, +5.4 pts] | 198 | +2.0 pts | [+0.0 pts, +4.7 pts] | 198 | +0.5 pts | [+0.0 pts, +1.6 pts] | 198 |
| data | 202 | 90.1% (182/202) | 90.1% (182/202) | 80.2% (162/202) | 90.1% (182/202) | +0.0 pts | [+0.0 pts, +0.0 pts] | 202 | +0.0 pts | [+0.0 pts, +0.0 pts] | 202 | +0.0 pts | [+0.0 pts, +0.0 pts] | 202 |

## Needle returned (secondary data metric, descriptive)

Needle anywhere in the data payload or the markdown, majority of rounds, over data tasks whose gold expects success. Unlike the primary data task, this ignores whether the arm claimed data success.

| Arm | n | Returned | Rate |
| --- | --- | --- | --- |
| A-main | 202 | 194 | 96.0% |
| B-branch | 202 | 198 | 98.0% |
| C-readability | 202 | 164 | 81.2% |
| D-variant | 202 | 197 | 97.5% |

### Per stratum (directional)

| Group | Units | A-main | B-branch | C-readability | D-variant | B - A | 95% CI | Paired n | D - A | 95% CI | Paired n | B - D | 95% CI | Paired n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| article | 69 | 88.4% (61/69) | 91.3% (63/69) | 87.0% (60/69) | 91.3% (63/69) | +2.9 pts | [+0.0 pts, +9.1 pts] | 69 | +2.9 pts | [+0.0 pts, +9.1 pts] | 69 | +0.0 pts | [+0.0 pts, +0.0 pts] | 69 |
| challenge | 20 | 90.0% (18/20) | 90.0% (18/20) | 5.0% (1/20) | 90.0% (18/20) | +0.0 pts | [+0.0 pts, +0.0 pts] | 20 | +0.0 pts | [+0.0 pts, +0.0 pts] | 20 | +0.0 pts | [+0.0 pts, +0.0 pts] | 20 |
| docs | 62 | 98.4% (61/62) | 98.4% (61/62) | 95.2% (59/62) | 98.4% (61/62) | +0.0 pts | [+0.0 pts, +0.0 pts] | 62 | +0.0 pts | [+0.0 pts, +0.0 pts] | 62 | +0.0 pts | [+0.0 pts, +0.0 pts] | 62 |
| job | 52 | 96.2% (50/52) | 96.2% (50/52) | 84.6% (44/52) | 96.2% (50/52) | +0.0 pts | [+0.0 pts, +0.0 pts] | 52 | +0.0 pts | [+0.0 pts, +0.0 pts] | 52 | +0.0 pts | [+0.0 pts, +0.0 pts] | 52 |
| listing | 52 | 90.4% (47/52) | 92.3% (48/52) | 63.5% (33/52) | 92.3% (48/52) | +1.9 pts | [+0.0 pts, +6.0 pts] | 52 | +1.9 pts | [+0.0 pts, +6.0 pts] | 52 | +0.0 pts | [+0.0 pts, +0.0 pts] | 52 |
| nonEnglish | 40 | 95.0% (38/40) | 95.0% (38/40) | 85.0% (34/40) | 95.0% (38/40) | +0.0 pts | [+0.0 pts, +0.0 pts] | 40 | +0.0 pts | [+0.0 pts, +0.0 pts] | 40 | +0.0 pts | [+0.0 pts, +0.0 pts] | 40 |
| product | 76 | 96.1% (73/76) | 97.4% (74/76) | 80.3% (61/76) | 97.4% (74/76) | +1.3 pts | [+0.0 pts, +4.1 pts] | 76 | +1.3 pts | [+0.0 pts, +4.1 pts] | 76 | +0.0 pts | [+0.0 pts, +0.0 pts] | 76 |
| spa | 29 | 58.6% (17/29) | 62.1% (18/29) | 13.8% (4/29) | 58.6% (17/29) | +3.4 pts | [+0.0 pts, +10.7 pts] | 29 | +0.0 pts | [+0.0 pts, +0.0 pts] | 29 | +3.4 pts | [+0.0 pts, +10.7 pts] | 29 |

## Latency, cost, reliability

| Arm | Rows | Latency p50 (ms) | Latency p95 (ms) | Browser-seconds | Browser-s per solved task-round | Error rate | Timeout rate | Flaky units | Confident-wrong units | Confident-wrong per task-round |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main | 297 | 1586 | 10081 | 661.4 | 1.14 | 5.4% | 0.0% | 0/400 (0.0%) | 16/400 (4.0%) | 9.8% |
| B-branch | 297 | 1683 | 10303 | 633.9 | 1.06 | 5.7% | 0.0% | 0/400 (0.0%) | 12/400 (3.0%) | 7.3% |
| C-readability | 297 | 344 | 1602 | 0.0 | 0.00 | 0.0% | 0.0% | 0/400 (0.0%) | 45/400 (11.3%) | 11.3% |
| D-variant | 297 | 1721 | 10321 | 652.5 | 1.11 | 5.7% | 0.0% | 0/400 (0.0%) | 12/400 (3.0%) | 8.9% |

Errors and timeouts count as wrong. Latency is over all rows (arm x page x round).

## Page-level success and extract

| Arm | Pages (all scored tasks correct) | Extract fields correct / wrong / abstained | Boilerplate present (read) |
| --- | --- | --- | --- |
| A-main | 67.4% (190/282) | 0 / 0 / 0 | 33.0% |
| B-branch | 71.6% (202/282) | 0 / 0 / 0 | 34.0% |
| C-readability | 61.4% (124/202) | 0 / 0 / 0 | 14.2% |
| D-variant | 68.1% (192/282) | 0 / 0 / 0 | 33.5% |

## Rounds present

- A-main: rounds 1; rows per round 1:297
- B-branch: rounds 1; rows per round 1:297
- C-readability: rounds 1; rows per round 1:297
- D-variant: rounds 1; rows per round 1:297
- No cut-short rounds recorded in meta.

## Gold coverage

Pages in gold: 297

| Task | Scored | Excluded | No status/body | Exclusion reasons |
| --- | --- | --- | --- | --- |
| block | 282 | 15 | 0 | excluded:block-unresolved: 3; excluded:block-inconsistent-with-page: 12 |
| read | 198 | 6 | 93 | excluded:read-unverified: 6 |
| data | 202 | 2 | 93 | excluded:data-unverified: 2 |
| extract | 180 | 16 | 101 | excluded:extract-unverified: 16 |
