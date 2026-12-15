# Phase 7 plan: decision-first HyperCrawl (Ghost v2)

Written 2026-12-13, after the call with the project's owner. It follows Phase 6 (merged into `claude/10x-phase6`). It is a plan. Nothing in it has been built or measured yet.

## 1. What the call settled

**The goal.** Find the cheapest, fastest route to the web with the fewest errors. That route has to do three things at once:

1. **Read** any page, including social platforms.
2. **Not be detected** as a bot. Detection means blocks, and on social sites it also means reduced reach.
3. **Act**: post, comment and fill in forms, not just find content.

Underneath all three is one principle: **save time and money**. The owner agreed that every feature must serve that, and that features which don't can go.

**Decisions made on the call:**

| Decision | Who |
| --- | --- |
| HyperCrawl's hot path needs no LLM. A decision maker picks the route; the LLM agent is a last resort or gets removed. | Owner: "it shouldn't need an LLM" |
| About 40% of the code is tech debt. A cleanse and refactor in the second repo is wanted. | Owner: "That's exactly what I want" |
| This becomes the new Ghost. It keeps Ghost's architecture plus HyperCrawl's edge cases, and ends as an open-source standard. | Both |
| Test LLM-with-reasoning against decision models on the same tools: success, latency, tool calls, cost. | Both: "we should definitely test both" |
| Bot avoidance is wanted across the whole web *and* on social sites. Reddit is the strictest and fails most. | Owner |

**One open disagreement.** The owner thinks some work needs LLM reasoning; the example was "find the top 10 viral posts in a niche, distil a formula, draft today's post". AJ thinks that is a workflow that scripts can run. Section 5 settles it with a measurement, not an argument.

## 2. What the code says today (checked, 2026-12-13)

| Area | Today | Gap against the goal |
| --- | --- | --- |
| Tool surface | **70** MCP tools. A `core` default toolset exists; every capability still registers its own "legacy" tool. | An agent choosing among 70 tools is slow and error-prone, and much of the surface overlaps: crawl, crawl_public, crawl_site, acquire, data, extract, generate, generate_public, run, apply… |
| Acting | `packages/platforms` reads only: profile, posts, events, guests, search, comments, company, followers, contact. **No write capability.** Posting goes through the generic `hypercrawl_browser_*` tools or the LLM agent. | "Act" has no scripts. Every post is either improvised by an LLM or hand-driven through clicks. |
| LLM | `packages/agent` is about 9,100 lines (DOM agent, set-of-marks, vision loop, model failover, Hermes transport). toolgen needs an LLM to generate tools. | These are the costly, slow rungs at the bottom of the ladder. Phase 6 already makes them fail fast with no key. |
| Learning | Reuse fired on **1 of 25** sites in the repeat-visit benchmark. Hydration and plain-fetch wins store nothing. | The Ghost loop is mostly missing (F5). |
| Change check | F4 structure fingerprint: reuse / heal / regenerate. 0 wrong reuses on 138 decisions. | Advisory only; no caller acts on it. |
| Proxy | Metered residential proxy with admission and pause. Platform accounts are pinned to a sticky residential exit. | No "near the account owner" geo choice. Cost is about $7/GB on IPRoyal. |
| Fingerprint | `locale: "en-US"`, a fixed 1366×900 viewport and a desktop-Chrome UA, hard-coded in `core/src/browser.ts`. No timezone setting. | Every HyperCrawl browser looks identical. A Portland IP with a mismatched timezone or locale is a known tell. |
| Human behaviour | None. Only the throttle's request jitter. Clicks and typing are instant. | Owner: "that's the thing that it's missing". |
| Accounts | Team cookie sync from the browser extension (`hypercrawl_cookie_sync`, `hypercrawl_account_*`). | Good base. Identity = cookies + exit + fingerprint + behaviour should be one bundle. |

**Evidence limits:**
- The Phase 5 and 6 runs used no proxy on **566 public pages**: 272 dev plus 294 holdout per arm, live.
- None of those were logged-in pages, and none were actions on LinkedIn, X or Reddit.
- "No proxy was fine" is proven for public reading only. It is untested for social sites and for actions.

## 3. Target architecture

```
request (intent + target + inputs)
   │
   ▼
1. Planner: intent → task graph. Template lookup, no LLM.
   │        "post on LinkedIn" = [ensure session] → [open composer] → [type] → [submit] → [verify]
   ▼
2. Router (decision model): for each step, pick a Script from the Library.
   │        Features: host, path template, intent, structure fingerprint (F4),
   │        auth state, egress, past success / latency / $ for this (script, host).
   ▼
3. Executor: run the script deterministically.
   │        Reads:   fetch → hydration → API replay → selector tool → render
   │        Actions: identity bundle → behaviour layer → scripted steps
   ▼
4. Verifier: postconditions (the post is visible, the value matches, no block page).
   │
   ▼
5. Log: every (features, script, outcome, latency, $) row trains the router.
```

**Script.** The unit of the library and of the moat. It is a versioned, typed recipe:
- `match`: host and path template, intent, required auth.
- `preconditions`: the structure fingerprint or regions it depends on (F4).
- `steps`: fetch, extract and browser steps, with selectors and fallbacks.
- `postconditions`: how success is proven.
- `profile`: expected cost, latency and egress need.

Reads and actions are both scripts. The F5 "per-site recipe" is a read script that was learned instead of written.

**Where an LLM is allowed.** Only at two edges, and never on the hot path:
1. **Authoring**: when no script matches, an LLM writes or repairs one *offline*. It is then saved, verified and reused. This is Ghost's background agent. The first visit can cost money; later visits must not.
2. **Content**: writing the post itself is the *caller's* LLM job (Grockbot, Claude). HyperCrawl takes the text as an input. This is where the owner's "marketing needs reasoning" belongs, and it does not need to sit inside the crawler.

**Router, in stages.** It starts simple and earns complexity with data:
- **v0:** rules plus the counts already kept in `capability_memory`, picking the cheapest script whose success rate on this host is at least 95%.
- **v1:** a contextual bandit (Thompson sampling over success, latency and $), so new scripts get tried without hurting success.
- **v2:** a trained model over the logs, once traffic exists. This is the network effect AJ described; it needs logs from v0 and v1 to exist first.

## 4. Workstreams

Each workstream is test-first, merges only through the gate, and pushes to the private repo only.

### P7.0 Verify before building (about 1 day)
- **Cloudflare claim.** Check whether Cloudflare's Browser Rendering really passes Cloudflare-protected sites, and LinkedIn and Reddit. My understanding is that Cloudflare marks its own rendering traffic as a bot (Web Bot Auth / verified bots), so sites that block bots still block it. Run it on the dev challenge pages (57 pages, 14 with scorable read/data tasks) and compare with our success rate and cost. If it wins, add it as a ladder rung; it costs less than residential at $7/GB. If it loses, drop the idea with the numbers.
- **Detector baseline.** Score our browser today on public fingerprint and bot detectors (CreepJS, BrowserScan, sannysoft-style checks). This is the "before" for P7.4.
- **Action test accounts.** One test account each on X, LinkedIn and Reddit, owned by the team, plus a private subreddit we control. *The team creates these. I won't create accounts.*
- **Tool usage inventory.** Find which of the 70 tools the owner's real agents (Grockbot, Team Nebula) actually call, from server logs or the owner's word. That list decides P7.1.

### P7.1 Cleanse: one obvious way to do each thing
- **Surface: 70 tools → about 8 verbs:**
  - `read(url)`
  - `data(url, fields)`
  - `act(target, intent, inputs)`
  - `find(query|site)`, covering search and map
  - `session`, covering accounts and cookies
  - `watch`, covering schedules, track and webhooks
  - `runs`
  - `status`
- The old names stay behind `HYPERCRAWL_TOOLSETS=legacy` for one release, then go.
- **LLM rungs:** move `packages/agent` behind an opt-in package and setting, off by default. Delete code paths with no callers after the inventory.
- **Duplicates:**
  - one crawl path instead of crawl / crawl_public / crawl_site;
  - one generate path instead of generate / generate_public;
  - one extract cache.
- **Exit:**
  - gate PASS against Phase 6 on dev;
  - full suite green;
  - fewer non-test lines in the default build: dead code plus the opt-in LLM package reach about 10–15% (Wave 0); 30% needs the consolidation in W1-surface as well, so 30% is a stretch goal, not a gate;
  - agent tool-selection accuracy measured before and after on a fixed set of 50 prompts.

### P7.2 Script library v0, reads (this is F5)
- Learn and store a read script per (host, path template) after the first win: plain fetch, hydration path, API replay or selector tool.
- Replay it on the next visit with the F4 structure check; there is no browser on `reuse`.
- Fix `pathTemplateOf` for single-word slugs.
- Fix the Ugmonk hang that escapes the 30 s budget.
- Fetch once for crawl and data together, so Hacker News doesn't wait out its crawl delay.
- **Exit:** the repeat-visit benchmark shows reuse on most sites and median visits 2..n at or under 0.3 s, with no rise in confident-wrong answers.

### P7.3 Script library v0, actions
- Deterministic scripts with verifiers:
  - LinkedIn post;
  - X post and reply;
  - Reddit comment, and post to an owned subreddit;
  - generic form fill;
  - login check.
- Each script declares its selectors and fallbacks, and uses F4 to detect a redesign (`regenerate` → flag for re-authoring, never guess).
- **Exit:** at least 95% success over 20 runs per script on the test accounts, zero duplicate posts, and a verified post URL returned.

### P7.4 Identity bundle and behaviour layer
- **Identity = cookies + sticky residential exit near the owner + a fingerprint that matches the exit:** timezone, locale, Accept-Language, plus a realistic screen and viewport per identity instead of a fixed 1366×900. It stays stable for that identity's lifetime.
- **Geo:** the owner sets a home city per account, and the exit is chosen in that city or region.
- **Behaviour** comes from measured human distributions, not constants:
  - log-normal think times;
  - curved mouse paths with overshoot;
  - per-character typing cadence with occasional corrections;
  - read and scroll dwell before acting;
  - per-account daily action caps and quiet hours.
- **Proxy decider:** direct first, and residential only for hosts that have shown they need it, remembered per host. Report $/GB and $ per success.
- **Exit:**
  - detector scores improve on the P7.0 baseline;
  - P7.3 action success holds;
  - Reddit-specific success measured on the test account over 2 weeks, with no shadowban (checked from a logged-out view).

### P7.5 Router and planner
- Router v0 (rules plus counts), then v1 (bandit). Every request logs (features, script, outcome, latency, $).
- Planner templates for multi-step work, including the owner's marketing example:

  `find top posts in niche → read each → extract metrics → rank → [caller LLM writes the draft] → act: post`

  Only the bracketed step uses an LLM, and it is the caller's.

### P7.6 The head-to-head the call asked for
- **Same tasks and same tools, two drivers:** (a) an LLM agent with reasoning over the HyperCrawl tools, and (b) the decision router with scripts.
- **Report:** success, latency p50 and p95, tool calls, tokens, $ per success, and confident-wrong rate.
- **Task set:** 30 read tasks, 15 action tasks and 5 multi-step workflows, including the marketing one.
- **Competitors on the read tasks:** Firecrawl, Apify, Browserbase, Browser Use, Cloudflare Browser Rendering; Exa and Tavily for search-style tasks. This needs API keys the team provides. Results get the same holdout seal and gate as Phases 5 and 6.

## 5. Order and why

**P7.0 → P7.1 → P7.2 → P7.3 → P7.4 → P7.5 → P7.6**
- Verify first, so we don't build on the Cloudflare claim or on "no proxy needed" for socials without data.
- Cleanse before adding, because new scripts and a router in the current 70-tool tangle would rebuild Ghost's complexity.
- Reads before actions, because the read library is mostly built (F3, F4, F5) and proves the script and router loop on safe traffic.
- The head-to-head comes last because it needs the router to exist. A quick early version (LLM agent vs today's ladder) can run after P7.1 to set a baseline.

## 6. Risks

- **Platform terms and account bans.** Automating posts on LinkedIn, X and Reddit breaks their terms. Detection costs the *account*, not just the request.
  - Keep actions to accounts the user owns, at human volumes, with daily caps on by default.
  - An open-source standard that markets itself as "undetectable" will draw platform countermeasures and bad press. Position it as "your agent, acting as you, from your own identity".
- **Cloudflare dependency.** If P7.0 shows it helps, it becomes one rung, not the foundation.
- **Benchmark honesty.** Action success on 3 test accounts is not success at scale. Report it as what it is.
- **Confidential material.** Nothing from the consulting engagement mentioned on the call (customers, deals, stack) goes into this plan, its benchmarks or its positioning.

## 7. Needs from the team

1. Test accounts on X, LinkedIn and Reddit, plus an owned subreddit.
2. Which tools their agents actually call.
3. API keys for the competitor comparison and the LLM-driver baseline, set in the environment, never pasted.
4. Each account owner's home city, for geo-matched exits.

## 8. Results

### Wave 0 findings (2026-12-13; 8 read-only investigators, reports in the experiment data folder `phase7/w0/`)

**Corrections to sections 2–4 of this plan:**

| Plan said | Wave 0 found | Effect |
| --- | --- | --- |
| "No write capability" | True of `packages/platforms`. Instagram write actions (story view, like, reply, follow, DM) already exist over REST, gated by `HYPERCRAWL_INSTAGRAM_ACTIONS=1`, with an idempotency key (`rest-wiring.ts:529-537`). | `act` reuses that response shape and the idempotency key. |
| LinkedIn post script | LinkedIn acting is blocked on purpose: the profile opens in read mode (`browser-tools.ts:118`), and the agent and apply refuse LinkedIn (`index.ts:2084, 2236`). | The LinkedIn post script is built and tested offline only. Lifting the read-only guard is a decision for the owner. |
| "Every browser looks identical" | The device profile is drawn at random for every context (`fingerprint.ts:180`), so it is *unstable* per account. Locale, viewport and Accept-Language are hard-coded; the CDP Accept-Language disagrees with the header (`stealth.ts:511`). No timezone is set anywhere. | P7.4 needs one seeded identity per account, not just geo-matched values. |
| Stealth assumed helpful | Baseline: every configuration was classed a bot (BrowserScan "Robot", Pixelscan "Bot Behavior Detected", CDP detected). The stealth patches *raise* Pixelscan flags from 3 to 11. Playwright runs chromium-headless-shell. | The biggest levers are new headless or real Chrome, removing the property patches, and cutting the CDP footprint. They rank above geo matching. |
| No geo choice | Geo exists for Instagram only (`applyGeo`, `proxy_geo` column). Other account paths would leave a literal `{city}` in a geo proxy template. `residentialGate` is never wired, so every blocked fetch goes residential. Bytes are counted per page, but never priced or tied to an outcome. | Geo and cost work in P7.4 start from these seams. |
| Request jitter | `jitterMs` defaults to 0. | There is no human timing at all. |
| 30% fewer lines | Dead code is about 1.5k lines (2.3%). Moving the LLM code out removes 6.6k (about 10%). Hiding legacy tools saves about 0.3k. | 30% needs consolidation (the second REST surface, duplicate crawl and generate paths). Now a stretch goal. |
| Cloudflare "bypasses all bot protection" | Cloudflare's docs say Browser Rendering requests "are always identified as bot traffic", carry Web Bot Auth signature headers that cannot be removed, and get bot score 1 under Bot Management. | Claim not supported. A live test stays BLOCKED (no keys). Not a ladder rung unless a live test shows wins. |

**Other findings:**
- **Tools:** 70 names = 67 legacy tools + 3 facade-only names. The default `core` toolset exposes 11. The bridge depends on `hypercrawl_linkedin_read` and `hypercrawl_status` by name, so those keep their names.
- **LLM:** 14 call sites. With no key, the agent, SoM and vision rungs fail in about 0 ms without opening a browser.
  - The CLI `agent` command still opens Chromium before it fails.
  - `HYPERCRAWL_VISION_PROVIDER=claude-cli` would use the machine's Claude login.
  - Hermes, Cursor and claude-cli report $0, so the cost caps never stop them.
- **Two session stores** (auth vs accounts) need merging for a real `session` verb.
- **Blocked:** real per-tool usage (needs the owner's logs); live Cloudflare and competitor runs (no keys); live selectors (no test accounts).

### Wave 1 results (2026-12-13; 4 worktree builders, each independently reviewed then fixed)

Merged into `claude/10x-phase6` in the order fix, llm, surf, read scripts. Every product change is a failing-test commit followed by its fix. All four reviewers found a major issue, and each was fixed test-first before merging: the same-URL throttle grace allowed unlimited fetches that skipped Crawl-delay; `read mode=linkedin` went around the bridge's by-name LinkedIn handling; HYPERCRAWL_LLM was added without regenerating the env docs; and the slug template merged fixed routes such as `/company/careers` and `/company/team`.

Deviation from the orchestration rules: `packages/mcp-server/src/index.ts` and `config.ts` were shared by region (config additions only), not owned by a single stream. All merges were clean. One integration fix was needed after merging: the surf helper `generateTemplate` clashed by name with the LLM bundle checks, and was renamed `runTemplateGeneration`.

**Live dev gate** (`--tasks read,data`, paired n=362):
- Against the stored Phase 6 run (`live-p6`, 5 h earlier): FAIL. Read lost 2.2 points of success, and confident-wrong rose 1.1 points. The pages behind it:
  - HN front page and a Craigslist search: the gold items are no longer on the live pages (checked by fetching them now). This is live-content drift.
  - Amazon search: it served its 503 page, and we returned that page as content. That was a real bug, now fixed test-first (`9e18ae5`, `0c6c23f`): a short 5xx or "something went wrong" page is a retryable UNREACHABLE.
  - redis.io: served a challenge page.
- Against Phase 6 code (546a070) re-run on the same pages at the same time (`live-p6-rerun`): **PASS**.

| B arm, 272 pages | Phase 6 (stored) | Phase 6 re-run (same time) | Wave 1 |
|---|---|---|---|
| Success, read+data (n=362) | 94.5% | 93.4% | 93.4% (+0.0 [-0.8, +0.8] vs re-run) |
| Confident wrong | 2.5% | 3.3% | 3.0% (-0.3 [-0.9, +0.0]) |
| Data success | 94.6% | 94.0% | 94.6% |
| p50 / p95 latency | 1.27 s / 6.6 s | 1.37 s / 6.6 s | **1.17 s / 5.36 s** |
| Slowest page | 65.8 s | 30.7 s | **13.1 s** |
| Pages over 8 s | 10 | 9 | **4** |
| Browser launched / browser-seconds | 130 / 407 | 130 / 349 | 130 / **318** |

Caveat: the Wave 1 run used the arm database with state learned in earlier runs, while the re-run started from a fresh database. Some of the latency gain may come from that.

The first live attempt scored 0% because the harness called `hypercrawl_crawl` and `hypercrawl_acquire` by name, and the new default toolset (`verbs`) no longer registers them. The harness now pins `HYPERCRAWL_TOOLSETS=crawl`. **Release note required:** existing MCP clients that call legacy tool names must set `HYPERCRAWL_TOOLSETS=legacy` (or `core`).

**Other Wave 1 measurements:**
- Read scripts, repeat-visit benchmark (dev, 25 sites, 89 pages): reuse on visits 2..n went from 5% (1 site) to **70% (21 sites)**. Median latency on visits 2..n went from 0.51 s to **0.34 s**, missing the 0.3 s target; it was 0.24 s before the review fixes. Gold-correct was 29/31 on visits 2..n and 47/51 cold.
- Ugmonk hang: 6 concurrent crawls took 5.2–126 s before and 5.1–17.9 s after, all within the 30 s budget. HN crawl then data dropped from 30.6 s to 1.05 s.
- Tools: 9 by default (the 8 verbs plus `linkedin_read` for the bridge), down from 11 in `core`. There are 75 registered names in total, because legacy names stay behind the `legacy` toolset. Tool-selection accuracy is BLOCKED (no API key); the 50-prompt fixture and scorer are in `bench/exp/tool-selection/`.
- Size: 66,751 → 66,368 non-test source lines (-0.6%). Dead code removed about 1.5k lines and the verbs added about 1.1k. The LLM code (about 5.9k lines in agent and toolgen) is now opt-in behind `HYPERCRAWL_LLM=0` and kept out of the default bundles, but it is not deleted. The 30% stretch goal is not met.
- Full suite: 6,057 passed, with only the 3 known machine-only failures.

### Wave 2 results (2026-12-13; 5 worktree builders plus a humanize A/B, each reviewed then fixed)

Merge order: runtime → actions, identity, router, behaviour, then humanize A/B. Pushed to
private only.

**Deviations, recorded honestly**
- The merge (8ba94ae) was pushed **before** the Wave 2 live gate ran. The gate then passed (below), but the order broke the rule.
- The runtime and router branches both shipped migration 0028. The router's was renumbered to **0029** (route_requests) with a regenerated snapshot and journal. The db tests pass (261).
- The router merge left the planner's verb table out of date (act `script`). It was fixed by updating the tables, with the existing `verbs-plan.test.ts` as the failing test.

**Live dev gate** (B arm, 272 pages, read+data n=362, fresh DBs on both sides, same-time Phase 6 rerun as baseline)

| | Phase 6, same time | Wave 2 | Wave 2 + auto headless (opt-in) |
|---|---|---|---|
| Gate vs Phase 6 | — | **PASS** (+0.0 pts success, +0.0 confident wrong) | **PASS** (+0.6 pts [+0.0,+1.8], +0.0 confident wrong) |
| Success / confident wrong | 93.4% / 3.0% | 93.4% / 3.0% | 93.9% / 3.0% |
| p50 / p95 / max | 1.24s / 6.24s / 89.0s | 1.40s / 7.44s / 30.4s | 1.35s / 6.93s / 30.4s |
| Median browser page | 2.85s | 3.19s | 3.33s |

Wave 2 matched Phase 6 on quality, but browser pages were slower: the paired median per
browser page was +0.31s vs Phase 6 (n=130). Pages that need no browser were barely
affected (median 0.57s vs 0.64s). The first hypothesis was that full Chromium was slower
than the headless shell, so `HYPERCRAWL_HEADLESS_MODE=auto` was built (test-first): the
shell for anonymous crawls, full Chromium for sessions. Live, it saved only **0.08s**
(paired median vs Wave 2, n=130), which is within noise. **The hypothesis was wrong.**
The default went back to `new` (full Chromium everywhere) and `auto` stays opt-in. The
~0.2–0.3s per-browser-page regression is **unexplained and open**. Candidates: the stealth
launch flags, the identity viewport, the new init scripts. A controlled profile is next.

**Stealth (identity track; fixture probes, Mac n=3, Linux n=3)**
- Playwright: BrowserScan Robot → Normal; Pixelscan bot flags 12 → 2; sannysoft 2 → 0; CreepJS headless/stealth 67%/60% → 0%/0%.
- Puppeteer: Pixelscan 7 → 2; BrowserScan Robot → Normal.
- The old JS patches caused most of the flags. The remaining "CDP detected" flag needs egress changes (Runtime.enable / addBinding shim, `__pw*` globals). Not done.

**Behaviour (human pacing; loopback fixture, n=60 actions per mode, Playwright and Puppeteer)**

| | off | light (default) | full |
|---|---|---|---|
| Success | 60/60 | 60/60 | 60/60 |
| Added per click, median / p95 | 0 | 275 / 482 ms | 2,086 / 3,347 ms |
| Added per typed entry, median | 0 | 2.06 s | 6.28 s |
| 50-step task, median of 5 | 5.4 s | 37.3 s | 160.0 s |
| Teleport clicks | 43/43 | 0/55 | 0/55 |
| Clicks within 1 px of centre | 1.00 | 0.02 | 0.02 |
| Zero-dwell actions | 44/48 | 0–2/60 | 0/60 |

- Light is the default. `HYPERCRAWL_HUMANIZE_FULL_HOSTS` lets an owner put specific hosts on full. Off is for read-only crawling and tests.
- Pacing now drives hypercrawl_session / act pages, executeApplication, the LinkedIn profile session and action scripts, which run on the session driver.
- Daily caps and quiet hours apply only to account-bound pacers, so they never refuse a generic long-running agent.
- **Not measured:** whether any real site challenges or restricts accounts by behaviour under any profile. The 14-day soak is designed but BLOCKED until `test-accounts.md` exists.
- Typing is light's main cost (~100 ms/char). Off fails two fixture scrolls in every repeat; that is an older bug in the unpaced path, not yet investigated.

**Action scripts (offline loopback, n=20 per row)**
- x.post, x.reply, linkedin.post (fixture), reddit.comment, reddit.post, form.contact: 20/20 succeeded with a verified permalink.
- A minor redesign healed 20/20. A major redesign returned `needs_reauthoring` 20/20.
- Same-key replay returned duplicate 40/40, with 0 duplicate receipts.
- login.check: logged_in and logged_out each 20/20.
- Limits: daily cap 20 per tenant per script per 24 h; minimum gap 60 s.
- **Live run BLOCKED** until test accounts exist.
- Known gap: with no DB, the in-memory receipt store let reddit.post and form.contact repost on replay (40/40); with Postgres configured, receipts dedupe.
- Known gap: `hypercrawl_apply` called directly accepts confirm without an idempotency key.

**Router (synthetic simulation, 6 hosts, n=5,000 per policy, seed 2026)**

| Policy | Success | $ / success | Regret |
|---|---|---|---|
| v0 | 96.2% | 0.01090 | 204.7 |
| v1 (Thompson) | 94.4% | 0.00542 | 25.2 |
| always-cheapest | 67.9% | 0.00081 | 1117.8 |
| always-most-reliable | 97.0% | 0.01933 | 577.1 |

These are simulated numbers, not live ones. Not yet wired: the router hook on ACT, and proxy bytes in recordOutcome.

**Review findings fixed test-first:** runtime dry-run relied on author labels (a blocker);
idempotency was off with no store; composer drafts produced false verification; redesign
detection was optional; the planner labelled dry-runs falsely; a surf-era LinkedIn bypass.

**Suite:** typecheck clean; `npm run bench -- --gate` exits 0; `npx vitest run packages bench`: 6,463 passed, 3 failed (the known machine-only failures: core fetchRenderedHtml ×2, cli connect-page-browser), 19 skipped.

**Next in this wave:** pacing decision model (fast by default, careful/safe on risk or friction) in progress; latency-regression profile.

### Holdout look 3: plan, written and committed before the holdout is opened

One fresh live round on the holdout pages (`$EXP/holdout/gold.json`). All three arms run in the
same window, each on a fresh database:
- **A:** Phase 6 at 546a070, in the `arm-p6` worktree via `--arm-a-root`.
- **B:** the Phase 7 branch at the commit that runs.
- **C:** Readability.

Output goes to `holdout/live-p7`. This replaces upstream `main` as arm A for this look, because
the question Phase 7 has to answer is Phase 7 vs Phase 6. Upstream `main` vs Phase 5 is look 2.

It is analysed once, with the same harness and scorer as the dev gates:

1. `HYPERCRAWL_EXP_HOLDOUT=1 analyze.ts --gold holdout/gold.json --live holdout/live-p7 --tasks read,data --holdout`.
2. **H1, success.** B − A page-task success, read and data, per task and per stratum, with 95% host-bootstrap CIs and McNemar.
   - Phase 7 is mainly a speed, action and cleanup phase, not an accuracy one, so the claim tested is **non-inferiority**.
   - The claim holds if the lower CI bound of B − A is above **−1.0 pts**.
   - Superiority is reported only if the lower bound is above 0.
3. **H2, confident wrong.** B − A, non-inferiority at **+0.5 pts**: the claim holds if the upper CI bound is below +0.5.
4. **Reported, with no hypothesis:**
   - latency p50 and p95;
   - browser-seconds;
   - browser launches per page load;
   - error rate per arm, from the same rows.
   - B vs C as the floor.
5. **Dev-only evidence:** no other Phase 7 claim (actions, pacing, stealth, router, repeat visits) is tested on the holdout. Those have no holdout labels and stay dev or fixture results.

Single round: more time-of-day noise than a 3-round look. The look is logged in
`bench/holdout-ledger.json`. No further holdout looks are planned for Phase 7.

### Wave 3 results (2026-12-13/14)

**Holdout look 3: results** (opened once, at 21:54 PST, per the plan above; ledger entry at ca8f684)

Fresh round on 294 holdout pages, 21:35–21:54 PST, all three arms in the same window: 882 rows, not cut short. Errors: A 24, B 21.

| Read + data, 411 page-tasks | A Phase 6 | B Phase 7 | B − A (95% CI, host bootstrap) |
|---|---|---|---|
| **Page-task success** | 89.8% | 89.5% | −0.2 pts [−0.7, +0.0]; McNemar 0 vs 1, p = 1.0 |
| Read | 91.2% | 90.7% | −0.5 pts [−1.5, +0.0] |
| Data | 88.4% | 88.4% | +0.0 pts |
| **Confident wrong** | 4.1% | 4.4% | +0.2 pts [+0.0, +0.7]; 1 vs 0 pages |
| Latency p50 / p95 | 1.22 s / 9.8 s | 1.24 s / 9.9 s | |
| Browser-seconds | 513.1 | 513.2 | |
| Error rate | 8.2% | 7.1% | |
| vs Readability floor | | | B − C +17.3 pts [+12.1, +22.5]; confident wrong 4.4% vs 11.9% |

- **H1, success non-inferiority (lower bound > −1.0 pts): met.** It is not superior.
- **H2, confident-wrong non-inferiority (upper bound < +0.5 pts): not shown.** The upper bound is +0.7, driven by a single page.
- Strata are identical except listing, at −1.7 pts [−5.4, +0.0].
- Phase 7 did not aim to change read accuracy, and on the holdout it did not.

**Dev live gate on the final merged code** (fresh DBs, same-time Phase 6 rerun, n=362 read+data): **PASS.** Success −0.3 pts [−2.0, +1.3], confident wrong −0.3 pts [−1.3, +0.6]. Browser-page median 3.75 s vs 3.26 s.

**Browser-page latency: cause found.** The cause is the full Chromium build that the identity track adopted for stealth. A controlled, interleaved, page-paired micro-benchmark (`bench/exp/render-latency.ts`) gave these results:
- **Concurrency 6, live, n=180 per config:** Wave 2 is +349 ms [221, 497] per browser page vs Phase 6. Wave 2 code on the headless shell is −22 ms [−82, 20].
- **Per-page CPU:** about 2× (Linux) to 3.5–4.5× (macOS) higher on the full build.
- **What doesn't help:** none of the other Wave 2 changes, and none of the tried launch flags (`--disable-gpu`, site-isolation, spare renderer) reduced it.
- **What the shell would cost in stealth:** sannysoft 0 → 4 fails, CreepJS like-headless 38% → 81%, Pixelscan fingerprint consistent → inconsistent.
- **Decision: keep the full build as the default.** `HYPERCRAWL_HEADLESS_MODE=auto`/`shell` remain opt-in for latency-first anonymous crawling.
- **Correction:** the earlier "auto saved only 0.08 s" came from comparing two runs at different times, which can't resolve this. That conclusion was wrong.
- **Open:** a clean probe showed both binaries running under both modes in the live harness. Not yet explained.
- **Not started:** pre-warming a spare context per pooled browser.

**Pacing decision model** (`HYPERCRAWL_HUMANIZE=auto`, now the default). Fast unless risk or friction calls for careful or safe. Loopback fixture, n=80 mixed actions, 50-step task, 3 repeats:

| 50-step task | all off | auto, no friction | auto, one friction at step 35 | all light | all full |
|---|---|---|---|---|---|
| Wall time (Playwright) | 3.6 s | 9.9 s | 42.1 s | 33.9 s | 153.9 s |

- Automation tells appeared only in actions auto ran fast.
- Friction escalation is sticky per host for the session. One incident therefore makes the rest of the session slower than all-light. The alternative is stepwise escalation (fast → careful → safe), which awaits a product decision.
- The LinkedIn profile session now runs safe by default.
- Real-site effect: **not measured.** BLOCKED on test accounts.

**Repeat visits** (final code, the same 25-site plan as Wave 1):
- Reuse on visits 2+: 70%. Correct 29/31.
- Median visits 2+: 0.35 s (Wave 1: 0.34 s; the 0.30 s target is missed).
- First visit 1.01 s (Wave 1: 0.89 s) and cold 0.85 s (0.70 s). This is the full-build cost above.
- LLM paths: BLOCKED with no key.

**Head-to-head (P7.6):** a harness in `bench/exp/h2h/`, with 50 tasks: 30 dev reads, 15 fixture actions, 5 workflows.

| Router + scripts, no model | n | Success | Confident wrong | p50 / p95 |
|---|---|---|---|---|
| All | 50 | 72% [60, 84] | 18% [8, 28] | 3.3 / 8.9 s |
| Read | 30 | 60% | **30%** | 2.4 / 6.8 s |
| Action (fixtures) | 15 | 100% | 0% | 4.0 / 5.2 s |
| Workflow | 5 | 60% | 0% | 8.9 / 9.0 s |

- **LLM driver (Sonnet): BLOCKED** with no `ANTHROPIC_API_KEY`. It is implemented with a hard `--max-usd` cap. Command: `ANTHROPIC_API_KEY=… npx tsx bench/exp/h2h/run.ts --driver llm --max-usd <cap> --out <dir>`.
- **Measured gaps:**
  - The public-HTTP read and the browser read accept challenge and app-shell pages as content: 9 confident-wrong reads, on challenge and SPA pages.
  - The planner has templates for only 2 of the 50 plans.
  - The `site_records` template breaks on `hypercrawl_map`'s string items.
  - The planner has no filter op.
  - The router is not called from any serving path, so `HYPERCRAWL_ROUTER*` settings have no effect yet.

**Adversarial review**
- **Correctness:** 10 findings, 4 reproduced. All 10 fixed test-first.
  - The worst: a pre-press failure blocked a post for good; a verifier exception left the receipt pending; real short pages were classified as server errors (from the Wave 1 fix); cap and gap races; apply idempotency lost on failure; the browser-pool cap doubled by purpose splitting.
- **Rules:** secrets, third-party content, deployment or account names, and engagement material are all clean. A pre-existing home path in `bench/holdout-ledger.json` was fixed and the ledger now redacts paths.
- **Test-first deviations** in the range: 6 minor ones, 2 of them borderline:
  - the migration renumber in a merge;
  - the planner table fix caught by an existing test;
  - a pacing tune;
  - a parameter-description fix;
  - a description-only change;
  - a rename.
  One further slip in Wave 3: a commit was pushed while a stale test expectation failed (02362de), fixed in the next commit.

**Docs:** README, USAGE, `docs/actions.md`, `docs/identity-and-pacing.md` and the router README.
- They cover the 8 verbs, the legacy-name upgrade note (breaking change), the opt-in LLM setting, action scripts, identity, pacing and headless modes.
- Six doc/code contradictions were fixed. The `HYPERCRAWL_TOOLSETS` config default now matches the runtime default (`verbs`).

**Size:** non-test TypeScript under `packages/*/src` grew from 65,761 lines (c7a944c) to 73,409 (+11.6%). Wave 1's cleanup cut 0.6%; the action runtime, router, identity and pacing work added more. The default MCP surface is 9 tools (8 verbs + linkedin_read), down from 11.

**Blocked, with exactly what unblocks it:**
- **LLM head-to-head and LLM repeat-visit paths:** `ANTHROPIC_API_KEY` in the environment.
- **Competitor comparison:** the competitors' API keys.
- **Live action scripts, real-site pacing and ban effects, the 14-day soak:** `/Users/ajgreen/Stash/hypercrawl-exp/test-accounts.md` listing test accounts and an owned subreddit.
