# Phase 5 experiment design: does the branch really crawl better?

Status: design, not started. Owner: private repo only.

## 1. Why the current benchmark is not enough

| Problem | Evidence | Consequence |
| --- | --- | --- |
| Labels are mostly machine-made | 265 of 272 corpus labels are `rule:` derivations from our own labeller; 7 are manual | The labeller's rules resemble the detector's rules, so agreement partly measures our rules against themselves |
| The "blind" set is burned | Phase 4 tuned block detection and data intent on it | 100% block accuracy and 94.9% data intent are dev numbers |
| Only cheap rungs on saved HTML | The live suite replays snapshots offline; no browser, escalation or real fetch | Says nothing about what a user sees end to end: success, latency, cost |
| No comparison arm | Every number is branch vs its own baseline file | Cannot say "better than upstream" or "better than alternatives" on the same pages |
| Small, curated, clustered | 272 pages / 180 hosts, picked by us | Wide confidence intervals (±6 pts per category); curation bias |
| 7 corrupted snapshots | Scrubber bug (fixed) | 7 of 9 remaining data-intent misses are artifacts |

## 2. Questions

- **Q1 (primary).** On pages we have never tuned on, does `claude/10x-phase4` complete more tasks correctly than upstream `main`, without more confident wrong answers?
- **Q2.** Where does it fail, by page type? (drives Phase 5 work)
- **Q3.** What does a successful task cost (money, browser seconds) and how long does it take?
- **Q4 (optional).** How does it compare with other crawlers on the same pages at the same time?

## 3. Unit of measurement: a task

A task is `(URL, intent, gold)`. Each page yields up to four tasks:

| Task | Gold (written by humans) | Correct when |
| --- | --- | --- |
| **block** | Is what the server returned the requested content? | System's blocked/not-blocked call matches |
| **read** | 3 key sentences from the main content + 1 boilerplate sentence | Markdown contains all 3 key sentences; boilerplate absence reported |
| **data** | A needle (a value visible on the page) and whether it should be reachable | Verdict matches and returned data contains the needle |
| **extract** | 2–5 named fields (price, title, author, salary...) on product/job/article/listing pages | Field-level correct / wrong / abstained |

**Confident wrong** (claimed success, gold disagrees) is tracked separately for every task: it is the failure users hate most.

## 4. Corpus

### 4.1 Splits

| Split | Pages | Hosts | Use |
| --- | --- | --- | --- |
| **dev** | ~800 (the 272 recaptured + ~530 new) | all 180 existing + new | Tune freely, look anytime |
| **holdout** | 600 | ≥ 250, none shared with dev | Sealed. Scored once per phase |

Split by **host**, not page: pages on one site share templates, so a host in both splits leaks. Cap 3 pages per host in holdout.

### 4.2 Holdout strata (600)

| Stratum | Pages | Stratum | Pages |
| --- | --- | --- | --- |
| article / news | 80 | SPA (client-rendered) | 70 |
| product | 80 | protected (bot challenge vendors) | 70 |
| listing / search | 70 | documents (PDF, DOCX, XLSX, PPTX) | 50 |
| job | 50 | non-English | 40 |
| docs / reference | 60 | login or paywall | 30 |

### 4.3 Sampling frame (reduce our curation bias)

- 70%: random sites from the Tranco top-1M list, stratified by rank bucket (top 1k, 1k–10k, 10k–100k, 100k–1M); pages picked at random from each site's sitemap, then assigned to a stratum.
- 30%: targeted lists for strata random sampling rarely hits (challenge vendors, SPAs, documents), drawn by a script with a fixed seed, not hand-picked.
- Every entry records its frame and seed.

### 4.4 Capture

`npm run bench:capture` as today: robots.txt honoured, ≤ 1 request/s per host, honest User-Agent, plain HTTP plus a real-browser render for every page (not only SPAs). Third-party HTML stays local and gitignored. No login, no CAPTCHA solving: challenge pages are measured for detection only.

## 5. Labels (no human labellers available)

Gold comes from two independent LLM labellers plus mechanical checks, never from our rule labeller
or from any arm's code.

1. **Two labellers, blind and independent.** Two different models (ideally different vendors; at
   minimum two different models with different prompts) each label every page from the rendered
   snapshot's visible text and a screenshot, without seeing any arm's output. Neither model is the
   one the arms use for toolgen.
2. **Mechanical verification.** A label is kept only if it checks out against the page:
   - needle, key sentences and field values must appear verbatim in the rendered visible text;
   - field values are cross-checked against JSON-LD / microdata when present;
   - `blocked` must be consistent with the render (a "not blocked" page must have main content
     beyond chrome; a "blocked" page must lack the content the URL promises).
3. **Agreement filter.** Pages where both labellers agree and the checks pass are **gold**.
   Disagreements go to a third model as adjudicator; still unresolved → excluded and counted.
4. **Reported:** κ between the two labellers per task type, the share of pages excluded, and
   results on gold pages only. Claims say "against LLM-labelled, mechanically verified gold".
5. **Optional human audit.** If anyone gets 1 hour: grade a random 50 holdout labels in the local
   labelling page; that estimates the label error rate. Not required to run the experiment.

The dev set keeps the rule labeller, re-checked by the same two-model process.

## 6. Arms

| Arm | What | Needs |
| --- | --- | --- |
| **A** | upstream `main`, pinned SHA | nothing |
| **B** | `claude/10x-phase4`, pinned SHA | nothing |
| **C** | floor: plain fetch + Readability | nothing |
| **D** (optional) | Crawl4AI, open source, run locally | nothing |
| **E** (optional) | Firecrawl / Jina Reader hosted APIs | accounts + keys, per-page fees |

All arms: same machine, same network vantage, same Chromium build, same LLM model and settings where an LLM is used. Versions recorded in a run manifest.

## 7. Procedure

1. **Freeze.** Commit this design, the hypotheses (§8) and the analysis script before any arm sees a holdout page.
2. **Capture + label** dev and holdout. Seal holdout: snapshots and labels live outside the repo; the scorer refuses them without `--holdout`, and every holdout run appends a line to `bench/holdout-ledger.json` (who, when, SHA). One look per phase.
3. **Offline replay** (deterministic, every arm that can take HTML): block, read, data, extract on the saved snapshots. Repeatable, free, gates regressions.
4. **Live end-to-end** (the real user experience): each arm gets the URL + intent and runs its full ladder (fetch, escalate, browser, LLM). For every page, arms run in random order within a 15-minute window so they see the same site state. Repeat on 3 different days. Record success, latency, browser seconds, LLM tokens, bytes.
5. **Score** with the frozen script. **Then** read failures on dev only to pick Phase 5 work.

## 8. Hypotheses and decision rules (pre-registered)

- **H1:** B's live task success on holdout is higher than A's. Claim "better" only if the 95% CI of the difference excludes 0.
- **H2:** B's confident-wrong rate is not higher than A's (non-inferiority margin +0.5 pts).
- **Ship rule for each later phase:** holdout success CI lower bound > −1 pt vs the previous phase **and** H2 holds. Otherwise the phase's changes are reworked on dev before another look.
- Everything else (per stratum, per task, cost, latency, Q4) is descriptive, with Holm correction if any of it is used as a claim.

## 9. Statistics

- Paired design: every arm runs the same pages. McNemar test for success; bootstrap CIs resampled **by host** (pages on one site are correlated), 10,000 resamples.
- Live repeats: a task counts as solved by majority of the 3 days; flakiness (solved on some days only) reported per arm.
- Power: with ~7% of pages where A and B disagree, 600 holdout pages detect a ~3 pt difference at 80% power, α = 0.05 (≈ 3.5–4 pts after host clustering). Per stratum, n = 50–80 gives ±6–8 pt CIs: directional only.
- Cost per successful task = (LLM $ + browser-seconds × rate + proxy $) / tasks solved, LLM priced from the provider's list at run time.

## 10. Resources

| Resource | Amount | Who | Required? |
| --- | --- | --- | --- |
| LLM API key (`ANTHROPIC_API_KEY`) | Labelling ~1,400 pages + adjudication + toolgen extraction for arms A/B on extract pages × 3 live days; tokens counted and priced before running | You | **Yes** |
| A second vendor's key (e.g. OpenAI or Google) | Second independent labeller | You | Recommended (without it, two Claude models label: weaker independence) |
| Approval for network traffic | Capture ~1,400 pages + live runs on holdout: 600 × 3 arms × 3 days ≈ 5,400 page loads (+ dev as wanted), ≤ 1 req/s per host | You | **Yes** |
| Run machine | This Mac. Same network all 3 live days, no VPN changes, plugged in and kept awake | local | — |
| Human audit | 1 hour, 50 labels | You | Optional |
| Second vantage proxy (`BENCH_CAPTURE_PROXY`) | A few GB of residential or datacenter proxy traffic | You | Optional (measures how blocks differ by network) |
| Competitor accounts (arm E) | Firecrawl / Jina keys, per-page fees | You | Optional |
| Disk | ~2–4 GB for snapshots + renders | local | — |
| Calendar time | Build ~2 days, capture ~1 day, LLM labelling a few hours, live runs 3 days, analysis ~1 day | — | ≈ 1 week |

What I build (TDD, parallel subagents): the sampler, host-disjoint splitter, holdout seal + ledger, the two-model labeller with mechanical verification and an audit page, the read/extract task scorers, arm adapters (A, B, C, D, E), the live runner with randomized interleaving, and the analysis script (McNemar, clustered bootstrap, cost per success).

## 11. Risks

- **Sites change between days.** Mitigated by interleaving arms per page and majority-of-3.
- **Label drift.** κ reported; adjudication rules written before labelling.
- **Holdout leakage through agents.** Agents never get the holdout path; ledger shows every look.
- **Being blocked during capture.** Polite rate limits; a block is itself a labelled outcome, not a failure of the experiment.
- **Terms of service.** Capture only public pages; no login, no CAPTCHA solving, no stored third-party content in git.

## 12. The 12-hour version (what we will actually run)

Constraints: no human labellers, no API key, this Mac only, hard stop 12 hours after start.

**LLM access.** Labelling uses the Claude Code CLI already signed in to the claude.ai subscription,
headless: `claude -p --model <m> --output-format json --tools "" --strict-mcp-config --setting-sources ""
--system-prompt <labeller prompt> --no-session-persistence`. Tested: ~840 tokens of overhead per call,
~1.4 s for a short Sonnet call. Usage counts against the subscription's limits, not an API bill; the
labeller backs off and resumes if it hits a limit. No tokens are read or copied; the CLI is used as is.

**Scope cuts.**

| Full design | 12-hour version |
| --- | --- |
| holdout 600 pages, ≥ 250 hosts | holdout **300** pages, ≥ 150 new hosts, ≤ 2 per host (MDE ≈ 5 pts) |
| dev ~800 | dev = the **272** recaptured pages |
| arms A–E | **A** (upstream `main`), **B** (branch), **C** (fetch + Readability) |
| two vendors label | **Sonnet** and **Haiku** label independently; **Opus** adjudicates disagreements; same vendor, so weaker independence (reported) |
| 4 tasks | block, read, data; extract scored on LLM-free output only (toolgen in the arms needs an API key: out of scope) |
| 3 live days | **3 live rounds ~3 h apart** in the window |

Holdout strata (300): article 40, product 40, listing 35, job 25, docs 30, SPA 35, protected 35,
documents 25, non-English 20, login/paywall 15.

**Timeline** (T = start; hard stop T+12h).

| When | What |
| --- | --- |
| T+0 – 2.5h | Build with TDD + parallel subagents: sampler + host-disjoint split + holdout seal; `claude -p` labeller + mechanical verifier; live runner + arm adapters (A in its own worktree of upstream `main`, C); analysis script |
| T+0 – 1h (parallel) | Recapture the 272 dev pages with the fixed scrubber |
| T+2.5 – 4h | Capture 300 holdout pages (plain + render) |
| T+4 – 7h | Labelling (background) |
| T+4.5h, T+7.5h, T+10.5h | Live rounds 1–3 (≤ 45 min each, 900 page loads each) |
| T+11.25 – 12h | Score, write results here and in the doc, report |

Anything not finished at T+12h is reported as not finished, never extrapolated.

### 12.1 Amendment before the holdout is opened (dev findings, 02:30 PST)

Made after the dev run and before any holdout scoring; the holdout ledger has no entries yet.

1. **Block detection is scored offline, not live.** On dev, 57 pages have snapshot gold "blocked" (the
   capture used the honest bench user agent) while both live arms received real content (e.g. 18 KB on
   an encyclopedia page). Gold describes the snapshot, not the live response, so live block calls cannot
   be compared with it. Block detection is now scored by `bench/exp/block-replay.ts`: each checkout's own
   `looksBlocked(html, status)` on exactly the labelled snapshot, analysed with `--tasks block`.
2. **H1 (live) uses read + data** (`--tasks read,data`). Live block calls are reported only descriptively.
3. **Extract** is no-signal for every arm (no arm returns fields without an LLM) and is not scored.
4. **Data, secondary:** "needle returned" (needle in the data payload or the markdown) is reported next to
   the pre-registered data task, because the HyperCrawl arms refuse to claim data success from page text
   alone while the Readability floor searches the text.
5. **Known label ambiguity:** the LLM labellers call login walls and empty app shells "blocked"; the product
   treats those as render or auth cases, not bot blocks. Most dev block misses for both arms are SPA app
   shells. Holdout block results are reported overall and without the `spa` stratum.

Holdout commands (run once, at the end):

    HYPERCRAWL_EXP_HOLDOUT=1 npx tsx bench/exp/analyze.ts --gold <data>/holdout/gold.json --live <data>/holdout/live --out <data>/holdout/report-live --tasks read,data --holdout
    npx tsx bench/exp/block-replay.ts --corpus <data>/holdout/corpus --gold <data>/holdout/gold.json --out <data>/holdout/block-replay
    HYPERCRAWL_EXP_HOLDOUT=1 npx tsx bench/exp/analyze.ts --gold <data>/holdout/gold.json --live <data>/holdout/block-replay --out <data>/holdout/report-block --tasks block --holdout

## 13. Results (2026-12-13, holdout opened once at 07:58 PST)

Run: 294 holdout pages (196 sites, random draw from the Tranco top-1M, host-disjoint from dev), labelled by two
Haiku passes with mechanical checks (Sonnet only on disagreements; κ block 0.74, data 0.80), three live rounds
at 01:27, 04:29 and 07:31 PST (882 rows each, none cut short), `main` 8d446d6 vs branch 253f537, no LLM in any
arm. Holdout ledger: two entries (live analysis, block replay), committed.

### Live: read + data (H1 / H2)

| Metric | A `main` | B branch | B − A | 95% CI (host bootstrap) | Verdict |
| --- | --- | --- | --- | --- | --- |
| **Page-task success, read + data** (411 units) | 65.9% | 70.6% | **+4.6 pts** | [+2.0, +7.5]; McNemar p < 0.0001 | **better** |
| Confident wrong | 3.4% | 3.9% | +0.5 pts | [−0.5, +1.5] | non-inferiority **not shown** |
| Read (204) | 91.7% | 91.7% | 0.0 | [−1.5, +1.5] | tie |
| Data (207) | 40.6% | 49.8% | **+9.2 pts** | [+4.3, +14.6] | directional |
| Needle returned anywhere (206) | 93.7% | 93.7% | 0.0 | — | tie |
| Readability floor, read + data | — | — | B vs C −1.7 pts [−7.7, +4.3] | | B no longer clearly below the floor; A is (−6.3 pts) |

By stratum (directional): listing +12.1 pts [+3.6, +21.7], non-English +8.9, job +5.5, challenge +4.5,
article +3.8, product +1.2, docs 0, SPA 0.

### Offline block detection on the labelled snapshots

| | A `main` | B branch | B − A | 95% CI |
| --- | --- | --- | --- | --- |
| All strata (276) | 87.7% | 86.2% | **−1.4 pts** | [−3.0, −0.3] |
| Without `spa` (241) | identical in every stratum | | 0.0 | |
| `spa` (35) | 48.6% | 37.1% | −11.4 pts | [−22.9, −2.9] |

All four pages where the branch differs are SPA app shells that the labellers call "blocked" and the branch's
Phase 4 SPA-shell exemption calls "not blocked" (the label ambiguity named in §12.1 item 5). Outside SPAs the
detectors agree on every page.

### Cost and speed (live, all rows)

| | A `main` | B branch | C Readability |
| --- | --- | --- | --- |
| Latency p50 / p95 | 2.73 s / 21.5 s | 2.55 s / 21.6 s | 0.26 s / 1.6 s |
| Browser-seconds total | 3,812 | 3,814 | 0 |
| Browser-s per solved task-round | 2.62 | 2.53 | 0 |
| Error rate | 5.2% | 5.6% | 0% |

### What this says

- Phases 1–4 improved real-page outcomes by **+4.6 points** on read + data, all from the data path (+9.2).
  Reading is a tie. This confirms the dev result (+3.9) on unseen pages.
- Block detection did **not** improve on independent labels; the Phase 4 "100%" was measured against our own
  rule labels. The branch is slightly worse only on SPA shells, by design of the R2 exemption.
- Confident wrong did not provably stay flat (+0.5 pts, CI up to +1.5).
- The Readability floor still beats both on data (76.3%) by searching page text; the HyperCrawl arms find the
  needle 93.7% of the time but only claim data success from structured data.

### Phase 5 targets, from the dev failure map

1. **Data path**: claim success from verified page text when no structured data exists (the gap to 93.7%).
2. **App shells and login walls**: decide one definition (block vs needs-render vs needs-auth), report it
   separately, and fix the SPA-shell regressions.
3. **Docs pages**: 58% for both arms vs 86% for Readability.
4. **Confident wrong**: drive it down with a gate, since non-inferiority was not shown.

Not measured: LLM extraction (no API key), documents, network bytes. Labels are LLM-made and mechanically
checked, not human-checked.

## 14. Gating a merge

Every Phase 5 merge is checked on real pages with `bench/exp/gate.ts`: the candidate's B-branch rows against
the baseline's B-branch rows on the same gold pages. Run the live harness on the candidate with the same gold
and rounds as the baseline, then:

```bash
# Preferred (paired): per page-task majority of rounds, host-cluster bootstrap, McNemar
npx tsx bench/exp/gate.ts --baseline-live <baseline-live-dir> --current-live <candidate-live-dir> \
  --gold ~/Stash/hypercrawl-exp/dev/gold.json [--tasks read,data] [--margin-pts 0.5]

# Fallback: two analyze.ts report.json files built from the same gold (point estimates only)
npx tsx bench/exp/gate.ts --baseline <baseline/report.json> --current <candidate/report.json> [--tasks read,data]
```

Exit code 1 on failure; the markdown summary (every check with its numbers) goes to stdout. A check fails when,
per task kind and overall (difference = candidate - baseline):

- (a) success: the 95% CI upper bound is below 0 (a provable drop);
- (b) confident wrong: the CI lower bound is above +margin (a provable rise);
- (c) confident wrong: the point estimate rises by more than 2 x margin (a large rise that is not yet proven).

The margin defaults to 0.5 pts. No paired units fails closed. Report mode has no CI, so it fails when success
drops, or confident wrong rises, by more than 2 x margin, and it refuses reports built from different gold.

The gate runs on dev gold. Holdout gold is refused unless `HYPERCRAWL_EXP_HOLDOUT=1` is set, which logs the look
to `bench/holdout-ledger.json` (§12.1); a merge gate is not a reason to spend the holdout.
