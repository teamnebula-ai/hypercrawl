# Analysis output (bench/exp/analyze.ts), verbatim

Tasks forming units: block, read, data, extract. Bootstrap: 10000 resamples by host, seed 20261213. A task counts as solved when solved in more than half of the rounds present.

**Primary scoring** (block task: strict, the default; the arm's blocked/open call must equal gold). Every section up to "Secondary scoring" uses it. A secondary scoring under the browser-readable block rule follows at the end.

## H1: B-branch vs A-main (primary: page-task success, majority of rounds)

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main -> B-branch | 619 | 2 | 69.5% | 86.4% | +17.0 pts | [+13.5 pts, +20.4 pts] | 113/8 | <0.0001 | <0.0001 |

Verdict: **better** (claim "better" only if the CI excludes 0). Ship-rule lower bound > -1 pt: yes.

## H2: confident-wrong rate, B-branch vs A-main

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main -> B-branch | 619 | 2 | 11.3% | 8.6% | -2.7 pts | [-5.0 pts, -0.8 pts] | 10/27 | 0.0076 | n/a |

Non-inferiority margin +0.5 pts on the upper CI bound of B - A: **non-inferior** (upper bound -0.8 pts).

## Descriptive comparisons vs C-readability (success)

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C-readability -> B-branch | 363 | 257 | 74.4% | 91.5% | +17.1 pts | [+11.7 pts, +23.1 pts] | 65/3 | <0.0001 | <0.0001 |
| C-readability -> A-main | 363 | 257 | 74.4% | 65.8% | -8.5 pts | [-15.7 pts, -1.1 pts] | 45/76 | 0.0062 | 0.0062 |

Confident-wrong rate:

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C-readability -> B-branch | 363 | 257 | 14.3% | 4.7% | -9.6 pts | [-13.3 pts, -6.3 pts] | 2/37 | <0.0001 | n/a |
| C-readability -> A-main | 363 | 257 | 14.3% | 5.8% | -8.5 pts | [-12.3 pts, -5.1 pts] | 5/36 | <0.0001 | n/a |

### Per task (directional)

| Group | Units | A-main | B-branch | C-readability | B - A | 95% CI | Paired n |
| --- | --- | --- | --- | --- | --- | --- | --- |
| block | 257 | 74.3% (191/257) | 79.0% (203/257) | 0.0% (0/1) (+256 no-signal) | +4.7 pts | [+0.4 pts, +9.4 pts] | 257 |
| read | 178 | 86.5% (154/178) | 89.9% (160/178) | 66.9% (119/178) | +3.4 pts | [+1.1 pts, +6.4 pts] | 178 |
| data | 184 | 46.2% (85/184) | 93.5% (172/184) | 82.1% (151/184) | +47.3 pts | [+38.0 pts, +56.6 pts] | 184 |
| extract | 160 | 0.0% (0/1) (+159 no-signal) | 0.0% (0/1) (+159 no-signal) | n/a (0/0) (+160 no-signal) | n/a | n/a | 0 |

## Needle returned (secondary data metric, descriptive)

Needle anywhere in the data payload or the markdown, majority of rounds, over data tasks whose gold expects success. Unlike the primary data task, this ignores whether the arm claimed data success.

| Arm | n | Returned | Rate |
| --- | --- | --- | --- |
| A-main | 184 | 169 | 91.8% |
| B-branch | 184 | 175 | 95.1% |
| C-readability | 184 | 152 | 82.6% |

### Per stratum (directional)

| Group | Units | A-main | B-branch | C-readability | B - A | 95% CI | Paired n |
| --- | --- | --- | --- | --- | --- | --- | --- |
| article | 174 | 82.6% (109/132) (+42 no-signal) | 97.0% (128/132) (+42 no-signal) | 83.3% (70/84) (+90 no-signal) | +14.4 pts | [+8.4 pts, +22.8 pts] | 132 |
| challenge | 86 | 40.2% (33/82) (+4 no-signal) | 57.8% (48/83) (+3 no-signal) | 39.3% (11/28) (+58 no-signal) | +18.3 pts | [+5.6 pts, +30.9 pts] | 82 |
| docs | 116 | 73.9% (68/92) (+24 no-signal) | 100.0% (92/92) (+24 no-signal) | 90.2% (55/61) (+55 no-signal) | +26.1 pts | [+19.6 pts, +31.9 pts] | 92 |
| job | 95 | 73.6% (53/72) (+23 no-signal) | 90.3% (65/72) (+23 no-signal) | 78.3% (36/46) (+49 no-signal) | +16.7 pts | [+0.0 pts, +26.7 pts] | 72 |
| listing | 84 | 56.3% (36/64) (+20 no-signal) | 79.7% (51/64) (+20 no-signal) | 52.5% (21/40) (+44 no-signal) | +23.4 pts | [+16.1 pts, +29.9 pts] | 64 |
| product | 185 | 81.4% (114/140) (+45 no-signal) | 93.5% (130/139) (+46 no-signal) | 80.9% (72/89) (+96 no-signal) | +11.5 pts | [+5.7 pts, +18.3 pts] | 139 |
| spa | 39 | 44.7% (17/38) (+1 no-signal) | 55.3% (21/38) (+1 no-signal) | 33.3% (5/15) (+24 no-signal) | +10.5 pts | [-3.2 pts, +23.1 pts] | 38 |

## Latency, cost, reliability

| Arm | Rows | Latency p50 (ms) | Latency p95 (ms) | Browser-seconds | Browser-s per solved task-round | Error rate | Timeout rate | Flaky units | Confident-wrong units | Confident-wrong per task-round |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main | 272 | 22023 | 67607 | 7152.6 | 16.63 | 5.9% | 0.7% | 0/620 (0.0%) | 70/620 (11.3%) | 11.3% |
| B-branch | 272 | 2199 | 8938 | 568.1 | 1.06 | 6.6% | 0.0% | 0/620 (0.0%) | 53/620 (8.5%) | 8.5% |
| C-readability | 272 | 328 | 1191 | 0.0 | 0.00 | 0.4% | 0.0% | 0/363 (0.0%) | 52/363 (14.3%) | 14.3% |

Errors and timeouts count as wrong. Latency is over all rows (arm x page x round).

## Page-level success and extract

| Arm | Pages (all scored tasks correct) | Extract fields correct / wrong / abstained | Boilerplate present (read) |
| --- | --- | --- | --- |
| A-main | 34.6% (89/257) | 0 / 0 / 2 | 40.1% |
| B-branch | 72.0% (185/257) | 0 / 0 / 4 | 39.0% |
| C-readability | 62.7% (116/185) | 0 / 0 / 0 | 20.3% |

## Rounds present

- A-main: rounds 1; rows per round 1:272
- B-branch: rounds 1; rows per round 1:272
- C-readability: rounds 1; rows per round 1:272
- No cut-short rounds recorded in meta.

## Gold coverage

Pages in gold: 272

| Task | Scored | Excluded | No status/body | Exclusion reasons |
| --- | --- | --- | --- | --- |
| block | 257 | 15 | 0 | excluded:block-inconsistent-with-page: 5; excluded:block-unresolved: 10 |
| read | 178 | 6 | 88 | excluded:read-unverified: 6 |
| data | 184 | 0 | 88 | - |
| extract | 160 | 16 | 96 | excluded:extract-unverified: 16 |

## Secondary scoring: browser-readable block rule

Block task, browser-readable rule (secondary): when gold says blocked (a plain HTTP client's capture) and the arm says open, the arm counts as right if its returned markdown is real content: no challenge, denied or interstitial text, not a raw data blob, and at least 300 visible characters (bench/exp/block-text.ts, independent of the product's detectors). If the returned text is challenge text or otherwise not real content, it stays wrong and confidently wrong. Every other case is scored as under the primary rule. No product gain is claimed from this scoring.

Both scorings side by side (units are page-tasks, majority of rounds; n in brackets):

| Arm | Scoring | Overall success | Block task | Confidently wrong | Page success |
| --- | --- | --- | --- | --- | --- |
| A-main | primary (strict) | 69.4% (430/620) (+159 no-signal) | 74.3% (191/257) | 11.3% (70/620) | 34.6% (89/257) |
| A-main | secondary (browser-readable) | 74.2% (460/620) (+159 no-signal) | 86.0% (221/257) | 6.5% (40/620) | 46.3% (119/257) |
| B-branch | primary (strict) | 86.3% (535/620) (+159 no-signal) | 79.0% (203/257) | 8.5% (53/620) | 72.0% (185/257) |
| B-branch | secondary (browser-readable) | 91.5% (567/620) (+159 no-signal) | 91.4% (235/257) | 3.4% (21/620) | 84.4% (217/257) |
| C-readability | primary (strict) | 74.4% (270/363) (+416 no-signal) | 0.0% (0/1) (+256 no-signal) | 14.3% (52/363) | 62.7% (116/185) |
| C-readability | secondary (browser-readable) | 74.4% (270/363) (+416 no-signal) | 0.0% (0/1) (+256 no-signal) | 14.3% (52/363) | 62.7% (116/185) |

| Arm | Block units rescored wrong -> right | Gold blocked, arm open, challenge text returned (stay wrong) |
| --- | --- | --- |
| A-main | 30 | 5 |
| B-branch | 32 | 0 |
| C-readability | 0 | 0 |

### Under the secondary scoring: B-branch vs A-main (descriptive)

Success (as H1):

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main -> B-branch | 619 | 2 | 74.3% | 91.6% | +17.3 pts | [+13.6 pts, +21.1 pts] | 119/12 | <0.0001 | <0.0001 |

Confident-wrong rate (as H2):

| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-main -> B-branch | 619 | 2 | 6.5% | 3.4% | -3.1 pts | [-4.8 pts, -1.5 pts] | 4/23 | 0.0003 | n/a |

### Per task, secondary scoring (directional)

| Group | Units | A-main | B-branch | C-readability | B - A | 95% CI | Paired n |
| --- | --- | --- | --- | --- | --- | --- | --- |
| block | 257 | 86.0% (221/257) | 91.4% (235/257) | 0.0% (0/1) (+256 no-signal) | +5.4 pts | [+0.0 pts, +11.2 pts] | 257 |
| read | 178 | 86.5% (154/178) | 89.9% (160/178) | 66.9% (119/178) | +3.4 pts | [+1.1 pts, +6.4 pts] | 178 |
| data | 184 | 46.2% (85/184) | 93.5% (172/184) | 82.1% (151/184) | +47.3 pts | [+38.0 pts, +56.6 pts] | 184 |
| extract | 160 | 0.0% (0/1) (+159 no-signal) | 0.0% (0/1) (+159 no-signal) | n/a (0/0) (+160 no-signal) | n/a | n/a | 0 |
