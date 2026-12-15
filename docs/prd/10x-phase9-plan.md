# Phase 9 plan: the pages we still lose

Status: approved by the owner on 2026-12-14. Branch `claude/10x-phase9`, cut from the Phase 8 head `3ccd6a7`.

## 1. Why

Phase 8 passed both pre-registered targets on holdout2. Success was 92.5% vs 91.3%, +1.3 pts [+0.2, +2.7], and confidently wrong was 3.0% vs 4.0% (§8 of the Phase 8 plan). The remaining losses are concentrated, not spread evenly.

The breakdown below comes from the dev (tuning) split only, using the latest Phase 8 dev run (`dev/live-p8b4`: 272 pages, 620 scored units, 1 round, B arm):

| Stratum | Success |
| --- | --- |
| challenge | 54.2% (45/83) |
| spa | 55.3% (21/38) |
| listing | 79.7% |
| all others | 90–100% |

| Task | Success |
| --- | --- |
| block | 77.4% (199/257) |
| read | 89.9% |
| data | 90.8% |
| extract | no signal (159 of 160 units have no usable label) |

- **Errors:** 17 of 272 pages (6.3%) end in an error, and an error scores every task on that page wrong. By error type: EMPTY 8 (spa 5, job 3); APP_SHELL 5 (challenge 3, spa 2); AUTH_WALL 4 (spa 3, challenge 1). So 10 of the 17 are spa pages.
- **Block disagreements:** this is a rough count by the orchestrator: an error is counted as "blocked", and rows whose gold has no verdict are skipped. Of 44 disagreements, 42 say "open" where gold says "blocked". Of those, 29 are challenge pages, 6 spa, 3 listing, 3 product and 1 article.
- **Data:** the gold needle is returned somewhere on 94.6% (174/184) of data tasks, but scored success is 90.8% (167/184).

These are dev numbers. They choose where to look; they are not evidence of an effect.

## 2. Hypotheses (pre-registered)

- **P9-H1. On challenge pages, missed blocks are real failures and not label artefacts.**
  - Some of the "open where gold says blocked" pages are real failures: HyperCrawl returns challenge or interstitial text as content.
  - Others are scoring artefacts: our browser got through, but the gold says blocked.
  - The share of each is unknown. The W0 hand-check (§3) measures it before any fix is built.
  - If at least 10 of the checked pages are real failures, the detection fix goes ahead. Below that, only the scoring fix (V1) goes ahead.
- **P9-H2. On spa pages, we give up before the content renders.**
  - Many EMPTY and APP_SHELL errors on spa pages are content that renders after we stop waiting.
  - Prediction: a content-based wait recovers at least half of the 13 spa and challenge EMPTY/APP_SHELL errors on dev.
  - Guardrails: no new confidently-wrong unit, true sign-in walls are still refused, and p50 latency rises by no more than 0.2 s.
- **P9-H3. On data tasks, we often hold the answer but report it wrong.**
  - Some of the 7 data tasks that carry the needle but score wrong are reporting faults: success not claimed, or the value in the wrong field.
  - Prediction: data success on dev rises by at least 2 pts, with no rise in confidently wrong.

## 3. Work items

- **W0. Hand-check, before anything else.**
  - For every dev page where B says "open" and gold says "blocked", the orchestrator reads our returned markdown and the gold's block evidence.
  - Each page is classed as:
    - (a) real failure: challenge, interstitial or empty-shell text returned as content;
    - (b) label artefact: real content returned;
    - (c) unclear.
  - Results go to `$EXP/phase9/handcheck-block.json`, which stays outside the repo because it holds third-party text. Counts go in §8 below.
- **D1. Challenge detection** (if P9-H1 holds).
  - Detect the challenge and interstitial patterns found in W0 class (a).
  - Fixtures are built from the shapes of those pages, not copies of their HTML.
  - Test first. Bar:
    - dev block task +5 pts;
    - no new "blocked" verdict on pages gold marks open;
    - the E1 classifier precision is not reduced.
- **D2. Content-based wait for spa pages** (P9-H2).
  - Before declaring EMPTY or APP_SHELL, wait for main-content text to stabilise, bounded by the existing render timeout.
  - Bar: the P9-H2 prediction and its guardrails.
- **D3. Data success reporting** (P9-H3).
  - Classify the 7 needle-present failures first, then fix the dominant cause test-first.
  - Bar: the P9-H3 prediction.
- **V1. Block scoring rule.**
  - For W0 class (b) pages, record a gold amendment ("blocked to a plain client, readable to a browser"). It applies to dev and to future holdouts.
  - The h2h scorer reads it.
  - This changes scoring only, never product code. It is reported separately so no product gain is claimed from it.
- **V2. holdout3.**
  - Sample and seal a fresh holdout before any D item merges:
    - new seed;
    - hosts disjoint from dev, holdout and holdout2;
    - about 300 pages, with spa and challenge strata kept at no less than their holdout2 share.
  - Label it with Haiku, with Sonnet settling disagreements, under `--max-usd`.
  - It is never opened until §6.
- **C1. Cleanup:**
  - the published CJS crash;
  - multi-round router benchmark;
  - tool-description headroom (currently 11 bytes).
  - Each is test-first and gated as usual. No holdout claim is made for C1.
- **Out of scope:**
  - **Live actions on real sites:** no test accounts are listed in `test-accounts.md`.
  - **Field-level extraction claims:** extraction is unmeasured.

## 4. Waves

| Wave | Runs | Merges when |
| --- | --- | --- |
| 0 | W0 hand-check; V2 sampling, capture and labelling; C1 builders | W0 counts recorded here; holdout3 sealed |
| 1 | D1 (if P9-H1 holds), D2, D3, V1 | Each item clears its bar; dev live gate PASS after each product merge |
| 2 | Adversarial correctness review; fixes test-first; docs; holdout3 look (§6) | Findings fixed; final report written |

## 5. Autonomy rules

Phase 8 §5 applies unchanged:
- orchestrator-only merges after check-red-first and gate-all;
- push only to the private remote;
- no PRs;
- stop conditions;
- never delete data;
- n and CI on every claim.

Spend: Haiku and Sonnet labelling only, capped at **$10** for the phase, with `--max-usd` on every call.

## 6. Final holdout look (fixed now; amended only by pinning before collection)

- **Collection:** one live round on holdout3 with four arms in the same window:
  - A = the Phase 8 head `3ccd6a7`;
  - B = the Phase 9 head, default config;
  - C = Readability;
  - D = the Phase 9 head without the V1 gold amendment applied in scoring. D is not a separate product arm; it is the same rows scored with the original gold.
- **SHA pinning:** a plan amendment, committed and pushed immediately before collection.
- **Primary (H1):** page-task success, B − A, host-bootstrap 95% CI, scored with the original gold.
  - Target: +1.5 pts, with the lower bound above 0.
  - Superiority is claimed only if the lower bound is above 0.
- **H2, confidently wrong, non-inferiority:** the upper bound of B − A must be at most +0.5 pts.
- **Secondary, descriptive:**
  - per stratum, with challenge and spa called out;
  - per task;
  - the same comparison under the V1-amended gold, reported apart;
  - p50 latency.
- **If H1 fails:** report as failed with the numbers. No re-run and no re-sample on holdout3.

## 7. Open decisions for the owner

- **Test accounts:** needed for live actions on real sites. Out of scope until provided.

## 8. Results

### W0 hand-check (2026-12-14, dev only)

Scope: the 42 dev pages where B says "open" and gold says "blocked" (`dev/live-p8b4`, B arm). For each page the orchestrator read:
- the live markdown we returned;
- the capture the gold label was made from (`bench/corpus/raw`).

Per-page notes are in `$EXP/phase9/handcheck-block.json`, outside the repo.

| Class | Pages | What it is |
| --- | --- | --- |
| (b) label artefact | 37 | We returned the real page. 34 of these captures were a challenge or denied page ("Just a moment…", "Access Denied", "Robot or human?", 403/429). The gold therefore describes what a plain client got, not what our browser got. The other 3 captures were normal pages labelled blocked in error (adjudicated). |
| (a) real failure | 3 | 1 spa page returned an embedded JSON state blob as content. 2 product pages returned a "page not found" page as content (a soft 404, not a block). |
| (c) unclear | 2 | A logged-out explore shell (182 chars), and a topic page with navigation only. |

By stratum, class (b) is: challenge 28, spa 4, listing 3, article 1, product 1.

**P9-H1 outcome: not supported.** 3 real failures, below the pre-registered 10, so D1 (challenge detection) is not built.

**What the hand-check shows instead.** The score rule counts a wrong block verdict as both a failure and confidently wrong (`bench/exp/score.ts`). So these 37 units are scored as wrong on both counts even though HyperCrawl returned the real page. If they are rescored, the dev numbers (descriptive only) become:
- block task: 77.4% → 91.8% (236/257);
- overall success: 84.8% → 90.8% (563/620);
- confidently wrong: 9.7% → 3.7% (23/620).

That rescoring is V1's job, and no product gain will be claimed from it. Holdout2 was labelled the same way, so its block scoring may carry the same artefact. V1 will check holdout2 descriptively; no new holdout2 claim follows from that.

**Follow-ups:**
- The soft-404 case (2 pages) joins D3's triage as a candidate "not found returned as content" fix.
- The JSON-blob case joins D2.

### holdout3 sealed (2026-12-14, before any D item merges)

- **Sample.**
  - `bench/exp/sample.ts` was run at seed 909, over the Tranco-style list.
  - It excluded the hosts in dev gold, holdout and holdout2 gold and sampled lists, and bench/corpus. That was 580 hosts in all.
  - Every stratum quota was filled: 4436 sites were probed to get 300 pages.
- **Capture.**
  - 299 of 300 pages were captured with `bench:capture`; spa pages were captured with `--render`.
  - The article list first stopped at URLs ending in `#`. This was fixed test-first in `1f1e341`: `#` now starts a comment only at the start of a line or after whitespace.
- **Labels.**
  - `label-llm.ts --split holdout --max-usd 5`, with Haiku labelling and Sonnet settling disagreements. Spend was $3.04.
  - Block kappa 0.80; expect-success kappa 0.88.
- **Counts by task:**

| Task | Agreed | Adjudicated | Excluded |
| --- | --- | --- | --- |
| block | 258 | 21 | 20 |
| read | 179 | 12 | 9 |
| data | 188 | 11 | 1 |
| extract | 145 | 28 | 17 |

- **The set.** `$EXP/holdout3/gold.json` has 299 pages from 198 hosts, with 0 hosts overlapping earlier sets. Its sha256 begins `8f0eeef02c21dd59`.
- **By stratum:**

| article | nonEnglish | challenge | docs | job | listing | product | spa |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 44 | 25 | 40 | 35 | 30 | 40 | 45 | 40 |

- **Status.** Nobody has run an arm on it or looked at any arm output on it. It is opened only for §6, once.
- **Phase 9 spend so far:** $3.04 of $10.

### V1 merged (`53b5381`)

V1 adds browser-readable block scoring as a secondary score. A gold-blocked page where the arm says "open" counts as correct only when an independent, bench-local detector reads the returned text as real content (at least 300 visible characters, not challenge text, not a data blob).

- **Primary scoring.** It is byte-identical to before.
- **Agreement with the W0 hand-check:** class b 37/37 correct; codepen (data blob) wrong; mastodon (thin) wrong. Both soft-404 pages and the medium page count as correct on the block task.
- **Dev results, B arm, descriptive:**

| Scoring | Overall success | Confidently wrong |
| --- | --- | --- |
| Strict (primary) | 84.8% (526/620) | 9.7% (60/620) |
| Browser-readable (secondary) | 91.3% (566/620) | 3.2% (20/620) |

- **Gate.**
  - gate:merge passed scan-diff and check-red-first, and gate-all passed typecheck and the bench gate.
  - vitest: 7091 passed. The 1 unexpected failure was `track-tools.test.ts`, which failed to load with ECONNRESET under machine load (four builders running). It passed 6/6 when rerun alone, and V1 touches no package code.

### D3 merged (`ff72033`)

D3 fixes how data results are reported:
- header, footer, center, menu and search count as block boxes in verified text;
- JSON-LD strings have their HTML entities decoded;
- a page whose whole first h1 is a not-found notice is a soft-404.

| Dev result (n = 184 data units, one round) | Value |
| --- | --- |
| Data task | +2.2 pts [+0.0, +5.2] |
| Data confidently wrong | 2 → 0 |
| Read task | unchanged |
| Live gate (`gate.ts --tasks read,data`) | PASS |

A gold amendment for two Hacker News pages was proposed but **not applied**. It is an owner decision.

### D2 stopped (not merged)

D2 is a content-based wait for SPA pages (`HYPERCRAWL_CONTENT_WAIT`, default off). It missed its bar after one fix and one retry, so under the stop rule it is not merged:
- recovery was 6–7 of 13 pages;
- strict confidently wrong went 3 → 8; the extra 5 are block-label artefacts ("enable JavaScript" captures);
- pooled latency rose by 0.12 s.

The branch `p9-d2-content-wait` is kept. Whether to merge it flag-off, with its two always-on changes (drop hidden JSON blobs from markdown; "something went wrong" pages become UNREACHABLE), is an owner decision.

### C1 merged (`9839385`)

- The published CJS bundle loads; it used to crash on `require()`.
- tools/list is 11,264 → 10,388 bytes. No description or parameter was removed.
- `bench/exp/router-rounds.ts` added. At N = 1, router on vs off showed no difference.
- gate:merge: typecheck and bench PASS. The full suite's 14 unexpected failures were load failures. Rerun alone, only the 3 known machine-only browser tests failed.

### Pre-look review and fix

A read-only adversarial review covered every product change since `3ccd6a7`. It found one bug, in D3's soft-404 h1 check:
- **The bug:** a prose-rich 200 page whose whole h1 is a bare "404", "Not Found" or "Error 404" (a docs page, a song called "404") was returned as EMPTY. The check ignored the page's rich-content flag.
- **The fix,** test first (red `39fce51`, green `4e831f4`):
  - the bare-h1 check applies only to pages without rich content;
  - an h1 inside a comment or `<template>` no longer counts.
- **Offline impact on the 272 dev captures:** 0 classifications change.
- **Live dev gate:** PASS (`dev/live-p9-h1fix`; 272 pages, one round; pre-fix `6274f15` vs fix `4e831f4`; read and data tasks):
  - success 91.4% vs 91.4%, +0.0 pts [+0.0, +0.0];
  - confidently wrong 4.1% → 4.4%, +0.3 pts [+0.0, +0.9].

  The one extra confidently wrong unit is a Mastodon Explore page (an SPA). The pre-fix arm got an empty render; the fix arm got the thin navigation text. Neither went through the soft-404 path, so this is live render timing, not the change.

The other four changes reviewed clean: entity decoding, block tags, tools/list compaction, and the tsup `ignoreAnnotations` change.

### Holdout3 look: pinned before collection

This amendment is committed and pushed before collection starts. Nothing about holdout3 has been opened: not its labels, its captures run through the product, or any arm's output.

- **Arms, one live round, same window, concurrency 6:**
  - **A:** Phase 8 head, `3ccd6a781e25a18a460922afe93f2943e625e179`, from worktree `arm-3ccd6a7`, DB `h3_p9_a`;
  - **B:** Phase 9 head, `4e831f408d9246556dbbf24fbb9f61f9238ac2e2`, default config, from worktree `arm-fix-p9head`, DB `h3_p9_b`;
  - **C:** Readability;
  - **D:** the original open-source release, `86022c41f7ee8198fe17a8b534d4822f4b7bc964`, DB `h3_p9_d`.
- **About arm D.** It was added after §6 was written. It is **descriptive only** and plays no part in H1 or H2: the goal is an unbiased original-vs-today number, since the README comparison is on dev pages. §6's "D", the same rows scored without the V1 amendment, is a scoring, not an arm. It is reported as the primary (strict) scoring below.
- **Units.** Read and data tasks (`--tasks read,data`), as in the Phase 8 holdout2 look. §6 said "page-task success" without naming tasks, so this pins it before any data exists. Block is reported descriptively under both scorings.
- **Single analysis invocation (one ledger entry):**

```
HYPERCRAWL_EXP_HOLDOUT=1 npx tsx bench/exp/analyze.ts --gold holdout3/gold.json --live holdout3/live-p9 \
  --out holdout3/report-p9 --tasks read,data --holdout --block-scoring browser-readable \
  --compare "A-main,B-branch;D-variant,B-branch"
```

- **Verdicts (§6, unchanged):**
  - **H1:** B − A target +1.5 pts with the lower bound above 0. Superiority is claimed only if the lower bound is above 0.
  - **H2:** upper bound of B − A at most +0.5 pts.
  - **If H1 fails:** reported as failed. No re-run, no re-sample.
- **Label file:** SHA-256 `8f0eeef02c21dd599b1cd88913f2ffc212602b60701c391d9732110143ccfcf7`; 299 pages, 198 hosts.

### Holdout3 look (2026-12-15, the only look)

- **Collection:** 06:33–07:22 UTC. 1,196 rows (299 pages × 4 arms), 82 errors (counted as wrong), nothing cut short. Arm SHAs match the pinning amendment.
- **Analysis:** one invocation. Ledger entry at `6080978`. Units: 390 read and data page-tasks, 0 excluded.

**H1 (B − A, target +1.5 pts with the lower bound above 0): FAILED.**

| | A (Phase 8) | B (Phase 9) | B − A (95% CI) |
| --- | --- | --- | --- |
| Success | 92.6% | 93.1% | +0.5 pts [−0.5, +1.6]. No significant difference: 3 units better, 1 worse |
| Confidently wrong | 3.1% | 2.3% | −0.8 pts [−1.8, +0.0] |

**H2 (upper bound at most +0.5 pts): PASSED.** The upper bound is +0.0 pts.

So Phase 9 is no worse than Phase 8 on unseen pages, but it did not deliver the gain it targeted. This matches what was merged:
- D1 was dropped after W0;
- D2 was stopped;
- D3 was the one product gain, and it was small on dev too (+2.2 pts [+0.0, +5.2] on data).

On holdout3, data is +1.0 pts [−1.0, +3.0] and read +0.0. Per stratum (directional, n = 12 each): challenge 75.0% vs 75.0%, spa 58.3% vs 66.7%.

**V1 secondary scoring:** no block units changed on holdout3. Block is not a unit here (`--tasks read,data`), so the overall numbers are identical under both scorings. Page-level success (all scored tasks right) is B 70.3% strict and 78.5% browser-readable.

**Descriptive: the original release (D, `86022c4`) vs Phase 9 on unseen pages.** These are pages neither was tuned on.

| | Original | Phase 9 | Phase 9 − original (95% CI) |
| --- | --- | --- | --- |
| Read and data tasks | 65.1% | 93.1% | +27.9 pts [+22.1, +33.8] |
| Data | 44.2% | 90.5% | +46.2 pts [+36.9, +55.3] |
| Read | 86.9% | 95.8% | +8.9 pts [+3.6, +15.1] |
| Confidently wrong | 4.4% | 2.3% | −2.1 pts [−4.3, +0.0] |
| Latency p50 / p95 | 5.0 s / 66.0 s | 1.6 s / 10.1 s | |
| Browser time, all pages | 4,901 s | 563 s | |

**Readability:** 74.4% success, 12.6% confidently wrong. Phase 9 is +18.7 pts [+13.1, +24.5] above it.

**Full test suite for the pre-look fix:** gate:merge on `6274f15..4e831f4`.
- scan-diff, check-red-first, typecheck and bench all PASS.
- vitest: 6,449 passed, 8 failed, 701 skipped.
  - 3 failures are the known machine-only browser tests.
  - The other 5 are in `packages/db/src/__tests__/provision-db.test.ts`, which needs a container runtime ("Could not find a working container runtime strategy"). Docker was not running on the machine, and the same 5 fail identically on the pre-fix code (`6274f15`). This is an environment gap, not the fix.
  - The 701 skips are the suites that need that runtime.
- **The suite has not been re-run with Docker up.**

**What this means for Phase 10.** On unseen pages, read (95.8%) and data (90.5%) are near their ceiling for this scorer. The remaining failures sit in thin strata (challenge, spa: 12 units each), where one look cannot resolve a 1.5-point target. Phase 10 should not set another overall-success target on read and data. It should either:
- target specific failure classes with their own sampled set; or
- move to measures this benchmark does not cover yet (real agent workloads, actions).

### Merge of remaining work (2026-12-15, owner instruction "merge everything into my repo")

**Merged:**

- **Upstream `origin/main`, via `68cf21a`.** Shawn's commits `78d785d` and `b1dfb2d` serve the browser test pages over loopback HTTP, so the three machine-only browser failures now pass.
  - One conflict, in `browser.test.ts`. The resolution keeps upstream's loopback fixture and our native `wd=false` stealth expectation.
  - Those three entries are removed from `bench/known-failures.json`.
- **`p9-d2-content-wait`, via `07d8fe1`.** Owner-approved, below its Phase 9 bar.
  - The content wait itself stays off unless `HYPERCRAWL_CONTENT_WAIT=1`.
  - Two fixes are on by default:
    - an app's rendered error view reads as UNREACHABLE;
    - a hidden JSON state blob is not returned as markdown.
  - Its two settings are now declared in the config schema (`b10799e`).

**Not merged:**

- `p8-arm-d`: a test arm that reverts F1.
- The HN gold amendment: a data change, still the owner's call.

**Checks:**

- **Live dev gate** (`28c61ed` vs `07d8fe1`, read and data, n=362): PASS.
  - Success 91.2% vs 90.9%, −0.3 pts [−0.9, +0.0].
  - Confidently wrong 4.4% vs 4.4%.
  - The swings were:
    - apps.apple.com returned 429 and adidas returned 403 from the sites;
    - other bot-challenge pages varied run to run;
    - codepen's baseline "content" was a JSON config blob, and is now EMPTY, which is the D2 fix working.
- **Typecheck and bench `--gate`:** PASS.
- **vitest:** 6,467 passed. Only the 5 `provision-db` tests fail, because they need a container runtime and Docker was not running. They fail identically before the merge.
- **scan-diff:** flags 4 files in upstream merge commit `8d446d6` (test fake keys, a fixture, a Dockerfile path). All are byte-identical before and after this merge, so the merge introduces nothing new.
- **check-red-first:** flags upstream's two test-only commits, which have no red/green pairing, and one D2 browser test that skips at red without a browser. Reviewed and accepted.
