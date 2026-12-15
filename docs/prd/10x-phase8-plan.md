# Phase 8 plan: trust before speed

Written 2026-12-14. Phase 8 follows Phase 7 (`claude/10x-phase6`, through c2eeb94). It is a plan; nothing in it has been built or measured yet. It is meant to run **fully autonomously**: every item has a test, an eval and a numeric acceptance bar, and the orchestrator can decide merge or stop without asking anyone.

## 1. Why

Phase 7 added acting, stealth and pacing, and kept read accuracy flat on the holdout (89.5% vs 89.8%, n=411). Its evals then found where HyperCrawl is still untrustworthy or slow:

| Finding | Evidence | Item |
| --- | --- | --- |
| The plain-fetch read accepts CAPTCHA and app-shell pages as content | Head-to-head router driver: 30% of 30 reads confidently wrong, 9 of them on challenge or SPA pages | F1 |
| HyperCrawl refuses pages that had the content | agent-browser bench: 9 of 64 browser pages refused; agent-browser's output had the needle on 2 of them | F2 |
| Challenge and SPA pages are the weakest classes | Holdout: challenge 50% (n=22), SPA 47% (n=19) | F1, F2 |
| Holdout confident-wrong non-inferiority not shown | +0.2 pts [+0.0, +0.7] against a +0.5 limit | F1, V3 |
| Browser pages cost about 0.35 s more since full Chromium | render-latency, concurrency 6, n=180 paired: +349 ms [221, 497] | S1 |
| MCP server start takes 0.9 s, more than the browser launch (0.34 s) | agent-browser bench, resources section | S2 |
| Action tasks take 3.5 s against agent-browser's 1.1 s | agent-browser bench, 15 loopback tasks | S3 |
| Only 2 of 50 head-to-head plans came from planner templates; `site_records` breaks on `hypercrawl_map` strings; no filter op | Head-to-head harness | C1 |
| The router only logs; `HYPERCRAWL_ROUTER*` has no effect | Phase 7 docs builder | C2 |
| Authored action scripts are in memory only | Phase 7 docs builder | C3 |
| Small correctness gaps | Phase 7 correctness review | C4 |
| One push went out with a failing test; six test-first deviations | Phase 7 rules audit | V1 |

Merged on 2026-12-14 before this phase starts: the compact snapshot read and ref-based steps behind `HYPERCRAWL_SNAPSHOT=1`. Live dev gate PASS against a same-time Phase 6 run (n=362: success +0.0 pts, confident wrong −0.3 pts [−0.9, +0.0]). Its gaps are item C6.

## 2. Goals and non-goals

**Goals, all measured:**
1. Confidently-wrong reads go down; success does not.
2. Fewer false refusals.
3. Browser-page latency and action time go down without losing stealth.
4. The router and planner become real product paths, behind flags.
5. The process itself becomes harder to get wrong: the checks that a person did by hand in Phase 7 become scripts in the gate.

**Non-goals:** anything that needs a key or an account. The LLM head-to-head, the decision-model step (karpo-style System 1), competitor comparisons and live posting stay blocked. Their harnesses may be built and unit-tested offline; nothing runs them.

## 3. Work items

Each item lists what changes, the eval that judges it, and the bar it must clear. "Dev" means dev gold and dev live runs only; the holdout is used once, at the end (§6).

### Accuracy

**F1. Block and app-shell detection on every read path.**
- One shared classifier decides `content | blocked | app_shell | empty` for plain fetch, rendered reads and the snapshot read. Signals: challenge vendor markers, interstitial titles, text-to-markup ratio, script-only bodies, known app-shell roots with no text, HTTP status.
- When plain fetch returns `blocked` or `app_shell`, escalate to the browser rather than returning it.
- **New eval E1, "page-state eval".** Label dev captures (Haiku labels, Sonnet on disagreement, never Opus; `--max-usd`) as content / blocked / app shell. Report precision and recall per class with CIs. The labelled set is dev-only and committed as labels, not HTML.
- **Bar:**
  - E1 blocked + app-shell recall ≥ 90% at precision ≥ 95%;
  - head-to-head router read confident-wrong from 30% to ≤ 10%;
  - dev live gate PASS.

**F2. Retry before refusing; return partial content with a label.**
- On a refusal, retry once with the next rung (a different wait, the browser, or a fresh context). If the page still looks blocked but has substantial text, return it with `state: "possibly_blocked"` instead of an error.
- **New eval E2, "false-refusal eval".** On dev pages where any arm, including agent-browser, returned the needle, count HyperCrawl refusals.
- **Bar:**
  - E2 false refusals at least halved against the Phase 7 baseline (2 of 64 in the ab-bench sample; re-measured on the full dev set at the start);
  - no rise in dev confident-wrong (upper CI < +0.5 pts against the same-time baseline).

**F3. More success on challenge and SPA pages** (added 2026-12-14).
- **Why:** about 90% of pages already work. Almost all of the remaining gap is on two classes: holdout challenge 50% (n=22) and SPA 47% (n=19). F1/F2 make HyperCrawl more honest about these pages, not better at reading them, so this is the only route to a visible accuracy gain.
- **Allowed approaches** (each one generic, never per site):
  - **Render strategy:** wait for hydration or network quiet instead of a fixed load event; scroll or expand to trigger lazy content; retry with a different wait.
  - **Read the data the SPA itself loads:** capture JSON/XHR responses during render and the embedded hydration state, and extract from them when the DOM is an empty shell.
  - **Alternate public forms of the same page:** AMP, oEmbed, RSS/Atom, and the `<link rel=alternate>` and canonical targets.
  - **Wait out non-interactive JavaScript challenges** in the stealth browser.
- **Not allowed:**
  - solving CAPTCHAs, by service or by hand;
  - paid solvers or proxies;
  - logging in or creating accounts;
  - anything that `docs/crawler-policy.md` forbids.
- **Eval:** dev challenge and SPA pages, tuned on 70% of hosts and reported on the held-back 30%, plus the full dev set. Live, paired, same time against the current head.
- **Bar:**
  - challenge + SPA success up by at least 10 pts on dev (paired CI lower bound above 0), including the held-back split;
  - no rise in confident-wrong (E1 and live gate rules);
  - browser-seconds per page reported.
  - At the final holdout2 look, challenge and SPA success are reported per stratum.

**F4. Markdown main-content selection** (added 2026-12-14; owner-approved).
- **Why:** F3's failure probe found that two dev pages fail because markdown conversion picks the wrong main content, although all their gold keys are in the rendered page:
  - homedepot: a lone banner `<article>` wins, so the read returns 197 characters;
  - target: a key heading sits outside `<main>` and is dropped.
- **Approach:** generic main-content selection rules, never per site. For example, reject a candidate container that holds a small share of the page's visible text, or fall back to the body when it does.
- **Bar:**
  - no read regression on the 64-page browser set and the dev live gate (gate.ts PASS);
  - confident-wrong upper CI < +0.5 pts;
  - tokens per page reported;
  - success on the two dev pages that motivated it is reported, not tuned on alone.
- Checked again at the holdout look.

### Speed

**S1. Pre-warmed browser context.** Keep one spare context per pooled browser so a page does not pay context creation. Bar: browser-page median on render-latency, concurrency 6, n ≥ 180 paired, at least 150 ms faster than c2eeb94, with no change in the detector probes (sannysoft 0 fails, CreepJS headless 0%).

**S2. MCP server cold start.** Lazy-load capabilities that the default `verbs` toolset does not touch. Bar: median server start to first tool response at least 40% faster, n ≥ 20.

**S3. Action-script time.** Cache authored scripts per host and version, and replace fixed waits with condition waits. Bar: the 15 loopback tasks keep 15/15, and the median falls from 3.5 s to ≤ 2.0 s with humanize off; the `auto` row reported beside it.

### Capability

**C1. Planner templates.** Add single-page read, single action script, and find → read → data → act. Add a filter op. Fix `site_records` on string items. Bar: at least 40 of the 50 head-to-head plans come from templates, and head-to-head workflow success rises from 3/5 to ≥ 4/5.

**C2. Router behind a flag.** `HYPERCRAWL_ROUTER=1` makes the verbs act on the router's choice instead of only logging it. It depends on F1. Bar, with the flag on:
- dev live gate PASS against flag off;
- browser-page share down, or latency p50 down, with CI;
- flag off is byte-identical to today, asserted by a test.

**C3. Persist authored action scripts** in the database (a new migration), with the same receipts and caps. Bar: survive a server restart in a test, and the head-to-head action tasks still pass.

**C4. Review gaps:**
- verbs reject undeclared arguments with a typed error instead of dropping them;
- `hypercrawl_status scripts` lists only action scripts;
- REST `POST /apply` gets the derived-key duplicate guard;
- a failed script call keeps its daily-cap slot.

Each is a failing test, then the fix.

**C5. Friction escalation.** Implement stepwise escalation (fast → careful → safe, one level per incident) as an option. The default stays sticky-to-safe until the owner decides. Bar: human-auto-bench reports both modes.

**C6. Snapshot and ref-step follow-ups** (from the snapshot/refs benchmark, merged 2026-12-14).
- An interactive-only snapshot mode (`maxLines` and `interactive: true`). Bar: median tokens ≤ 900 on the 64-page set, with needle returned no worse than markdown, paired CI.
- Snapshot reads use the same escalation ladder as markdown reads (fetch-first, proxy/stealth rungs). Bar: snapshot errors ≤ markdown errors on the 64-page set.
- Narrow the irreversible-target check: "Start a post" and "View post" are not commits; submit controls inside a form still are. Bar: a labelled fixture set of 40 controls, zero missed commits, false confirmations ≤ 10%.
- Receipts and idempotency keys for confirmed ref-step commits, reusing the action-script receipts store. Bar: a repeated confirmed step does not post twice in a test.

### Validation and evals (V)

**V1. Automated rule checks in the gate.**
- `bench/exp/check-red-first.ts`: for a commit range, every red commit touches only test files, and its tests fail at the red commit and pass at the fix. The orchestrator runs it before every merge.
- `bench/exp/gate-all.ts`: runs typecheck, `bench -- --gate` and the full suite, and fails on any non-zero exit or any failure outside the known-failures list. That list is a committed file, so a new failure can't hide. Every push goes through it.
- A secrets and names scan: no keys, `.env`, `hosted.json`, home paths or named deployments in the diff.

**V2. Evals join the gate.** E1, E2, the head-to-head router driver (read confident-wrong, action success) and the 15 loopback action tasks run as part of `gate-all` with committed thresholds. A threshold may only be tightened, never loosened, without a written reason in the PRD.

**V3. A fresh holdout.** The current holdout has been opened three times, so it is spent for confirmatory claims. Before any Phase 8 product change merges:
- sample a new holdout from the Tranco list, stratified the same way (no overlap with dev or the old holdout);
- capture and label it;
- seal it.

Opening rules as before: the orchestrator alone, once, after the analysis plan is committed.

**V4. Paired, same-time baselines everywhere.** Every latency claim uses an interleaved, paired run against the baseline commit, never a comparison between two runs at different times. That mistake produced a wrong conclusion in Phase 7.

## 4. Waves

| Wave | Runs in parallel | Merges when |
| --- | --- | --- |
| 0 | V1, V3, E1 labelling, E2 baseline | Gate-all exists and passes; the new holdout is sealed |
| 1 | F1, F2, S1, S2, C4 | Each item clears its bar; dev live gate PASS after each product merge |
| 2 | C1, C2 (needs F1), C3, S3, C5, C6, F3 (needs F1), F4 | Each item clears its bar; dev live gate PASS |
| 3 | V2 thresholds committed; adversarial correctness and rules review; docs; holdout look (§6) | The review findings are fixed test-first; the final report is written |

## 5. Autonomy rules

These are the Phase 7 hard rules, unchanged, plus:
- **Orchestration:**
  - the orchestrator dispatches builders into worktrees and merges only after check-red-first and gate-all pass;
  - it pushes only to the private remote;
  - it opens no PRs.
- **Spend:** no paid API calls except Haiku and Sonnet labelling for E1 and V3, capped at $10 total with `--max-usd`. No other keys are used or requested.
- **Stop conditions:**
  - a bar fails twice on the same item after a test-first fix, which stops that item, not the wave;
  - a hard rule would be broken;
  - a dev live gate fails twice;
  - spend would pass $10.
  Stopped items are reported as unfinished with their numbers.
- **Data:** never delete the old or new holdout, dev gold or earlier runs; rename instead.
- **Reporting:** every claim carries n and a CI. Anything unfinished, blocked or below its bar is reported as exactly that.

## 6. Final holdout look

### Plan, written and committed before holdout2 is opened

One live round on holdout2 (`$EXP/holdout2/gold.json`: 297 pages, 193 hosts, sealed at seed 808,
never opened). All four arms run in the same window, each HyperCrawl arm on a fresh database:
- **A:** Phase 7 head, c2eeb94 (detached worktree, `--arm-a-root`).
- **B:** the Phase 8 head at the commit that runs, with default config (no experimental flags:
  `HYPERCRAWL_ROUTER` and `HYPERCRAWL_SNAPSHOT` unset, escalation sticky).
- **D:** the same Phase 8 head with the F1 merge reverted (`--arm-d-root`). This arm exists for
  the F1 revert rule below.
- **C:** Readability, the floor.

Output goes to `holdout2/live-p8`. Collection is `live-run.ts --gold holdout2/gold.json --round 1
--out holdout2/live-p8 --arms A-main,B-branch,C-readability,D-variant --arm-a-root <c2eeb94 worktree>
--arm-d-root <D worktree> --db-a/--db-b/--db-d <fresh DBs> --concurrency 6`. Round 1 sets the seed.

**SHA pinning.** B and D are pinned by a plan amendment committed and pushed immediately before
collection starts. It records the B SHA (the then-current Phase 8 head) and the D SHA (that head with
F1's merge reverted, conflicts resolved as recorded in the D commit message), and changes nothing else
in this plan.

**Pinning amendment (2026-12-14, committed and pushed before collection starts).**
- A = `c2eeb94` (worktree `arm-c2eeb94`, DB migrated with A's own migrations).
- B = `1c73f0d` (the pushed Phase 8 head; this amendment commit changes only this document, so B's
  code is identical to the commit that carries it). B runs from the main checkout.
- D = `30f70ad3d4320e71ee0b3027cd3a07583a84e1c6` (branch `p8-arm-d` on the private remote): `1c73f0d`'s code
  (`9bd2e1d` plus docs) with `git revert -m 1 cb87a7b`. Conflict choices are in its commit message.
  `page-class.ts` is byte-identical to `cb87a7b^1`. That also drops W3's narrowing of the pre-F1
  "sign in to …" gate phrase (681beca), which was part of the same sign-in fix. **B − D therefore
  measures F1 plus that narrowing and W3's snapshot blocked carry**, not F1 alone. E1 on D equals pre-F1
  on every classifier verdict (296 captures).
- Fresh DBs `h2_p8_a`, `h2_p8_b`, `h2_p8_d`. Round 1, concurrency 6, arms `A-main,B-branch,C-readability,D-variant`.

It is analysed once, in a single invocation (one ledger entry), with the same scorer as the dev gates:

1. `HYPERCRAWL_EXP_HOLDOUT=1 npx tsx bench/exp/analyze.ts --gold holdout2/gold.json --live holdout2/live-p8
   --out holdout2/report-p8 --tasks read,data --holdout --compare "A-main,B-branch;A-main,D-variant;D-variant,B-branch"`
2. **H1, success (B − A).** Non-inferiority. The claim holds if the lower bound of the 95%
   host-bootstrap CI is above **−1.0 pts**. Superiority is reported only if the lower bound is above 0.
3. **H2, confident wrong (B − A).** Non-inferiority. The claim holds if the upper CI bound is
   below **+0.5 pts**. Superiority is claimed only if the upper bound is below 0.
4. **F1 revert rule** (owner-approved 2026-12-14). F1 merged although it missed several dev bars.
   Corrected on 2026-12-14 after the rules audit; the approval was first given on a softer framing:
   - dev confident-wrong upper CI +1.9 vs < +0.5 (point estimate +0.6, one page);
   - E2 4/184, no reduction from baseline;
   - head-to-head read confident-wrong 33.3% vs ≤ 10%;
   - E1 blocked+app_shell precision 94.1% plain and 91.5% rendered vs ≥ 95%.
   Re-confirmed by the owner on the corrected numbers (2026-12-14): F1 stays, under this revert rule.
   C6 stays merged, flag-off by default, despite missing its escalation bar by one error (12 vs 11); owner-approved 2026-12-14. If H2 fails, F1 is reverted on its own and the result is reported for both arms:
   - for D, the H1/H2 numbers from the same window;
   - for B − D, confident wrong and success.
   There is no second look. If H2 passes, the B − D difference is reported anyway.
   **If H1 fails** (B − A success lower bound ≤ −1.0): Phase 8 is reported as failing non-inferiority
   on success. The per-stratum B − A and B − D tables are reported so the cause can be located, but no
   item is reverted on the strength of this look, and there is no second look.
5. **Reported, with no hypothesis tested:**
   - success and confident wrong per stratum (article, product, spa, challenge, listing, docs,
     job, nonEnglish), including challenge and SPA (F3, F4);
   - latency p50/p95;
   - browser-seconds;
   - errors per arm;
   - B vs C.
6. **Dev-only evidence.** These have no holdout labels and stay dev or fixture results:
   - actions, pacing and escalation (C4, C5, S3);
   - server start (S2);
   - saved scripts (C3);
   - templates (C1);
   - the router flag (C2);
   - snapshot follow-ups (C6).

Single round: more time-of-day noise than a three-round look. The look is logged in
`bench/holdout-ledger.json` with `holdout: "holdout2"`. No further holdout2 looks are planned for
Phase 8.

## 7. Open decisions for the owner

- Friction escalation default: **decided 2026-12-14: sticky stays the default.** Stepwise is opt-in through `HYPERCRAWL_HUMANIZE_ESCALATION=stepwise` until a real-account test exists.
- Keys and accounts, which unblock the parts left out above:
  - `ANTHROPIC_API_KEY` for the LLM head-to-head;
  - `OPENROUTER_API_KEY` for the decision-model step;
  - competitor keys;
  - `test-accounts.md` for live posting and ban effects.

## 8. Results: holdout2 look (2026-12-14, opened once)

Collection 14:33–15:03 PST, round 1, all four arms in the same window: 1,188 rows (297 pages × 4), not cut
short; the arm SHAs recorded by the runner match the pinning amendment. Analysed once, in a single
invocation (one ledger entry). Gold: 297 pages from 193 hosts; 400 scored read+data units (8 excluded as unverified).

| Read + data, 400 units | A Phase 7 (`c2eeb94`) | B Phase 8 (`1c73f0d`) | D Phase 8 without F1 | C Readability |
|---|---|---|---|---|
| **Success** | 91.3% | **92.5%** | 92.3% | 74.0% |
| Read (198) | 92.4% | 94.9% | 94.4% | 67.7% |
| Data (202) | 90.1% | 90.1% | 90.1% | 80.2% |
| **Confident wrong** | 4.0% | **3.0%** | 3.0% | 11.3% |
| Pages with every task correct | 67.4% | 71.6% | 68.1% | 61.4% |
| Latency p50 / p95 | 1.59 / 10.1 s | 1.68 / 10.3 s | 1.72 / 10.3 s | 0.34 / 1.6 s |
| Browser-seconds | 661 | 634 | 653 | 0 |
| Error rate | 5.4% | 5.7% | 5.7% | 0% |

Pre-registered hypotheses (95% host-bootstrap CIs):
- **H1, success B − A: +1.3 pts [+0.2, +2.7]. Non-inferiority met; superior by the plan's rule
  (lower bound > 0).** McNemar 5 vs 0 pages, p = 0.06 (Holm 0.19), so the page-level test alone is not significant.
- **H2, confident wrong B − A: −1.0 pts [−2.4, 0.0]. Non-inferiority met** (upper bound 0.0 < +0.5).
  Superiority is not claimed (the upper bound is not below 0); 4 vs 0 pages.
- **F1 revert rule: not triggered** (H2 passed). F1 stays.
- B − D (F1 plus the W3 sign-in narrowing and snapshot blocked carry): success +0.3 [0.0, +0.8] (1 page,
  spa), confident wrong 0.0 [0, 0]. **F1 makes no measurable difference on the holdout.**
- D − A: success +1.0 [0.0, +2.4], confident wrong −1.0 [−2.4, 0.0]. Most of Phase 8's gain does not come from F1.

Per stratum (directional, B − A): spa +3.4 [0, +10.7], article +2.9 [0, +9.1], listing +1.9 [0, +6.0],
product +1.3 [0, +4.1]; challenge, docs, job and nonEnglish 0.0. Gains are on reads (+2.5 [+0.5, +5.4]);
data is unchanged. vs Readability: B +18.5 pts [+13.4, +23.9], confident wrong 3.0% vs 11.3%.

Reported as measured: n is small for the per-stratum rows; one round only; latency p50 +0.1 s vs A.
