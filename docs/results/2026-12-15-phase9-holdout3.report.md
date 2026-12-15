# Analysis output (bench/exp/analyze.ts), verbatim

Tasks forming units: read, data. Bootstrap: 10000 resamples by host, seed 20261213. A task counts as solved when solved in more than half of the rounds present.

**Primary scoring** (block task: strict, the default; the arm's blocked/open call must equal gold). Every section up to "Secondary scoring" uses it. A secondary scoring under the browser-readable block rule follows at the end.

Compared pairs (baseline -> arm), all from this one analysis: A-main -> B-branch; D-variant -> B-branch. Holm p adjusts over every pair's H1 and the descriptive C comparisons.

## H1: B-branch vs A-main (primary: page-task success, majority of rounds)

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main -> B-branch | 390 | 0 | 92.6% | 93.1% | +0.5 pts | [-0.5 pts, +1.6 pts] | 3/1 | 0.6250 | 0.6250 |

Verdict: **no significant difference** (claim "better" only if the CI excludes 0). Ship-rule lower bound > -1 pt: yes.

## H2: confident-wrong rate, B-branch vs A-main

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main -> B-branch | 390 | 0 | 3.1% | 2.3% | -0.8 pts | [-1.8 pts, +0.0 pts] | 0/3 | 0.2500 | n/a |

Non-inferiority margin +0.5 pts on the upper CI bound of B - A: **non-inferior** (upper bound +0.0 pts).

## H1: B-branch vs D-variant (primary: page-task success, majority of rounds)

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D-variant -> B-branch | 390 | 0 | 65.1% | 93.1% | +27.9 pts | [+22.1 pts, +33.8 pts] | 114/5 | <0.0001 | <0.0001 |

Verdict: **better** (claim "better" only if the CI excludes 0). Ship-rule lower bound > -1 pt: yes.

## H2: confident-wrong rate, B-branch vs D-variant

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D-variant -> B-branch | 390 | 0 | 4.4% | 2.3% | -2.1 pts | [-4.3 pts, +0.0 pts] | 2/10 | 0.0386 | n/a |

Non-inferiority margin +0.5 pts on the upper CI bound of B - D: **non-inferior** (upper bound +0.0 pts).

## Descriptive comparisons vs C-readability (success)

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C-readability -> B-branch | 390 | 0 | 74.4% | 93.1% | +18.7 pts | [+13.1 pts, +24.5 pts] | 84/11 | <0.0001 | <0.0001 |
| C-readability -> A-main | 390 | 0 | 74.4% | 92.6% | +18.2 pts | [+12.3 pts, +24.2 pts] | 84/13 | <0.0001 | <0.0001 |
| C-readability -> D-variant | 390 | 0 | 74.4% | 65.1% | -9.2 pts | [-16.4 pts, -2.1 pts] | 57/93 | 0.0041 | 0.0082 |

Confident-wrong rate:

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C-readability -> B-branch | 390 | 0 | 12.6% | 2.3% | -10.3 pts | [-14.1 pts, -6.5 pts] | 5/45 | <0.0001 | n/a |
| C-readability -> A-main | 390 | 0 | 12.6% | 3.1% | -9.5 pts | [-13.6 pts, -5.5 pts] | 8/45 | <0.0001 | n/a |
| C-readability -> D-variant | 390 | 0 | 12.6% | 4.4% | -8.2 pts | [-12.3 pts, -4.3 pts] | 10/42 | <0.0001 | n/a |

### Per task (directional)

| Group | Units | A-main | B-branch | C-readability | D-variant | B - A | 95% CI | Paired n | B - D | 95% CI | Paired n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| read | 191 | 95.8% (183/191) | 95.8% (183/191) | 69.1% (132/191) | 86.9% (166/191) | +0.0 pts | [+0.0 pts, +0.0 pts] | 191 | +8.9 pts | [+3.6 pts, +15.1 pts] | 191 |
| data | 199 | 89.4% (178/199) | 90.5% (180/199) | 79.4% (158/199) | 44.2% (88/199) | +1.0 pts | [-1.0 pts, +3.0 pts] | 199 | +46.2 pts | [+36.9 pts, +55.3 pts] | 199 |

## Needle returned (secondary data metric, descriptive)

Needle anywhere in the data payload or the markdown, majority of rounds, over data tasks whose gold expects success. Unlike the primary data task, this ignores whether the arm claimed data success.

| Arm | n | Returned | Rate |
| --- | --- | --- | --- |
| A-main | 195 | 188 | 96.4% |
| B-branch | 195 | 191 | 97.9% |
| C-readability | 195 | 160 | 82.1% |
| D-variant | 195 | 177 | 90.8% |

### Per stratum (directional)

| Group | Units | A-main | B-branch | C-readability | D-variant | B - A | 95% CI | Paired n | B - D | 95% CI | Paired n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| article | 80 | 95.0% (76/80) | 97.5% (78/80) | 86.3% (69/80) | 65.0% (52/80) | +2.5 pts | [+0.0 pts, +6.6 pts] | 80 | +32.5 pts | [+19.2 pts, +47.5 pts] | 80 |
| challenge | 12 | 75.0% (9/12) | 75.0% (9/12) | 0.0% (0/12) | 66.7% (8/12) | +0.0 pts | [+0.0 pts, +0.0 pts] | 12 | +8.3 pts | [-16.7 pts, +33.3 pts] | 12 |
| docs | 47 | 91.5% (43/47) | 91.5% (43/47) | 83.0% (39/47) | 68.1% (32/47) | +0.0 pts | [+0.0 pts, +0.0 pts] | 47 | +23.4 pts | [+8.2 pts, +38.0 pts] | 47 |
| job | 50 | 94.0% (47/50) | 96.0% (48/50) | 82.0% (41/50) | 74.0% (37/50) | +2.0 pts | [+0.0 pts, +6.1 pts] | 50 | +22.0 pts | [+8.9 pts, +35.4 pts] | 50 |
| listing | 63 | 96.8% (61/63) | 96.8% (61/63) | 69.8% (44/63) | 58.7% (37/63) | +0.0 pts | [+0.0 pts, +0.0 pts] | 63 | +38.1 pts | [+26.9 pts, +48.5 pts] | 63 |
| nonEnglish | 44 | 97.7% (43/44) | 97.7% (43/44) | 86.4% (38/44) | 68.2% (30/44) | +0.0 pts | [+0.0 pts, +0.0 pts] | 44 | +29.5 pts | [+11.4 pts, +50.0 pts] | 44 |
| product | 82 | 90.2% (74/82) | 90.2% (74/82) | 70.7% (58/82) | 65.9% (54/82) | +0.0 pts | [+0.0 pts, +0.0 pts] | 82 | +24.4 pts | [+9.3 pts, +38.1 pts] | 82 |
| spa | 12 | 66.7% (8/12) | 58.3% (7/12) | 8.3% (1/12) | 33.3% (4/12) | -8.3 pts | [-25.0 pts, +0.0 pts] | 12 | +25.0 pts | [+0.0 pts, +58.3 pts] | 12 |

## Latency, cost, reliability

| Arm | Rows | Latency p50 (ms) | Latency p95 (ms) | Browser-seconds | Browser-s per solved task-round | Error rate | Timeout rate | Flaky units | Confident-wrong units | Confident-wrong per task-round |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main | 299 | 1633 | 10074 | 559.1 | 0.97 | 10.7% | 0.0% | 0/390 (0.0%) | 12/390 (3.1%) | 6.4% |
| B-branch | 299 | 1637 | 10134 | 563.1 | 0.97 | 11.4% | 0.0% | 0/390 (0.0%) | 9/390 (2.3%) | 5.7% |
| C-readability | 299 | 282 | 1251 | 0.0 | 0.00 | 0.3% | 0.0% | 0/390 (0.0%) | 49/390 (12.6%) | 12.5% |
| D-variant | 299 | 5014 | 65987 | 4901.4 | 10.63 | 5.0% | 0.3% | 0/390 (0.0%) | 17/390 (4.4%) | 11.0% |

Errors and timeouts count as wrong. Latency is over all rows (arm x page x round).

## Page-level success and extract

| Arm | Pages (all scored tasks correct) | Extract fields correct / wrong / abstained | Boilerplate present (read) |
| --- | --- | --- | --- |
| A-main | 69.9% (195/279) | 0 / 0 / 5 | 35.8% |
| B-branch | 70.3% (196/279) | 0 / 0 / 5 | 35.8% |
| C-readability | 63.5% (127/200) | 0 / 0 / 0 | 12.1% |
| D-variant | 35.8% (100/279) | 0 / 0 / 3 | 33.7% |

## Rounds present

- A-main: rounds 1; rows per round 1:299
- B-branch: rounds 1; rows per round 1:299
- C-readability: rounds 1; rows per round 1:299
- D-variant: rounds 1; rows per round 1:299
- No cut-short rounds recorded in meta.

## Gold coverage

Pages in gold: 299

| Task | Scored | Excluded | No status/body | Exclusion reasons |
| --- | --- | --- | --- | --- |
| block | 279 | 20 | 0 | excluded:block-inconsistent-with-page: 16; excluded:block-unresolved: 4 |
| read | 191 | 9 | 99 | excluded:read-unverified: 9 |
| data | 199 | 1 | 99 | excluded:data-unverified: 1 |
| extract | 173 | 17 | 109 | excluded:extract-unverified: 17 |

## Secondary scoring: browser-readable block rule

Block task, browser-readable rule (secondary): when gold says blocked (a plain HTTP client's capture) and the arm says open, the arm counts as right if its returned markdown is real content: no challenge, denied or interstitial text, not a raw data blob, and at least 300 visible characters (bench/exp/block-text.ts, independent of the product's detectors). If the returned text is challenge text or otherwise not real content, it stays wrong and confidently wrong. Every other case is scored as under the primary rule. No product gain is claimed from this scoring.

Both scorings side by side (units are page-tasks, majority of rounds; n in brackets):

| Arm | Scoring | Overall success | Block task | Confidently wrong | Page success |
| --- | --- | --- | --- | --- | --- |
| A-main | primary (strict) | 92.6% (361/390) | - | 3.1% (12/390) | 69.9% (195/279) |
| A-main | secondary (browser-readable) | 92.6% (361/390) | - | 3.1% (12/390) | 78.5% (219/279) |
| B-branch | primary (strict) | 93.1% (363/390) | - | 2.3% (9/390) | 70.3% (196/279) |
| B-branch | secondary (browser-readable) | 93.1% (363/390) | - | 2.3% (9/390) | 78.5% (219/279) |
| C-readability | primary (strict) | 74.4% (290/390) | - | 12.6% (49/390) | 63.5% (127/200) |
| C-readability | secondary (browser-readable) | 74.4% (290/390) | - | 12.6% (49/390) | 63.5% (127/200) |
| D-variant | primary (strict) | 65.1% (254/390) | - | 4.4% (17/390) | 35.8% (100/279) |
| D-variant | secondary (browser-readable) | 65.1% (254/390) | - | 4.4% (17/390) | 45.2% (126/279) |

| Arm | Block units rescored wrong -> right | Gold blocked, arm open, challenge text returned (stay wrong) |
| --- | --- | --- |
| A-main | 0 | 0 |
| B-branch | 0 | 0 |
| C-readability | 0 | 0 |
| D-variant | 0 | 0 |

### Under the secondary scoring: B-branch vs A-main (descriptive)

Success (as H1):

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main -> B-branch | 390 | 0 | 92.6% | 93.1% | +0.5 pts | [-0.5 pts, +1.6 pts] | 3/1 | 0.6250 | 0.6250 |

Confident-wrong rate (as H2):

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main -> B-branch | 390 | 0 | 3.1% | 2.3% | -0.8 pts | [-1.8 pts, +0.0 pts] | 0/3 | 0.2500 | n/a |

### Under the secondary scoring: B-branch vs D-variant (descriptive)

Success (as H1):

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D-variant -> B-branch | 390 | 0 | 65.1% | 93.1% | +27.9 pts | [+22.1 pts, +33.8 pts] | 114/5 | <0.0001 | <0.0001 |

Confident-wrong rate (as H2):

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D-variant -> B-branch | 390 | 0 | 4.4% | 2.3% | -2.1 pts | [-4.3 pts, +0.0 pts] | 2/10 | 0.0386 | n/a |

### Per task, secondary scoring (directional)

| Group | Units | A-main | B-branch | C-readability | D-variant | B - A | 95% CI | Paired n | B - D | 95% CI | Paired n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| read | 191 | 95.8% (183/191) | 95.8% (183/191) | 69.1% (132/191) | 86.9% (166/191) | +0.0 pts | [+0.0 pts, +0.0 pts] | 191 | +8.9 pts | [+3.6 pts, +15.1 pts] | 191 |
| data | 199 | 89.4% (178/199) | 90.5% (180/199) | 79.4% (158/199) | 44.2% (88/199) | +1.0 pts | [-1.0 pts, +3.0 pts] | 199 | +46.2 pts | [+36.9 pts, +55.3 pts] | 199 |
