# HyperCrawl benchmark results

Generated 2026-12-13 04:57 UTC by `npm run bench:report` from bench results JSON. Metrics only.

## Headline

Real-page corpus (272 labelled pages, blind): block detection accuracy 97.1%, recall 94.3%, false-positive rate 2.3%; data-intent verdicts correct 88.8% of 178; LLM-free field recall from the cheap data rung 61.4% of 241 gold fields; toolgen extraction not run (no LLM configured).

Hand-written fixtures (`latest`): block detection accuracy 99.1%, FPR 1.6%.

The two are reported separately on purpose: fixture numbers come from pages we wrote; corpus numbers come from real pages we never tuned on.

## Corpus

272 pages from 180 hosts, captured 2026-12-13 to 2026-12-13; 23 also have a real-browser render.

| category | pages | labelled | gold blocked | data-intent labels | extraction labels | skipped URLs |
| --- | --- | --- | --- | --- | --- | --- |
| product | 52 | 52 | 2 | 50 | 32 | 0 |
| article | 48 | 48 | 6 | 38 | 30 | 5 |
| docs | 31 | 31 | 0 | 19 | 23 | 0 |
| listing | 25 | 25 | 3 | 16 | 8 | 9 |
| job | 35 | 35 | 0 | 35 | 9 | 0 |
| spa | 24 | 24 | 3 | 10 | 3 | 6 |
| challenge | 57 | 57 | 39 | 10 | 5 | 8 |
| total | 272 | 272 | 53 | 178 | 110 | 28 |

| skipped because | URLs |
| --- | --- |
| robots.txt disallows the bench UA | 19 |
| robots.txt unreachable (treated as disallow) | 5 |
| fetch error / timeout | 3 |
| page gone (404/410) | 1 |

| gold block kind | pages |
| --- | --- |
| challenge marker: challenges.cloudflare.com | 15 |
| challenge marker: captcha-delivery.com | 9 |
| http-403 | 9 |
| challenge marker: _cf_chl_opt | 5 |
| challenge marker: px-captcha | 5 |
| rate-limit | 3 |
| challenge marker: g-recaptcha | 1 |
| challenge marker: awsWaf | 1 |
| captcha-interstitial | 1 |
| http-200 | 1 |
| challenge marker: cdn-cgi/challenge-platform | 1 |
| js-interstitial | 1 |
| js-challenge | 1 |

## Live corpus results (`live-corpus`, 2026-12-13)

Real-browser renders (23 pages, mostly SPAs): accuracy 91.3%, recall 100.0%, FPR 10.0%.

Block-detection disagreements with gold (by corpus id and host; no page content):

- missed block: `challenge-autotrader-com-cad45974` (autotrader.com, HTTP 200, challenge:g-recaptcha")
- missed block: `challenge-kayak-com-6aaf5714` (kayak.com, HTTP 200, captcha-interstitial)
- false positive: `job-careers-duolingo-com-0738217f` (careers.duolingo.com, HTTP 200)
- false positive: `job-careers-duolingo-com-32fc35f9` (careers.duolingo.com, HTTP 200)
- false positive: `job-careers-duolingo-com-611e20fb` (careers.duolingo.com, HTTP 200)
- missed block: `product-addons-mozilla-org-26d36211` (addons.mozilla.org, HTTP 200, js-challenge)
- false positive: `spa-crates-io-232ec28a` (crates.io, HTTP 200)
- false positive: `spa-music-youtube-com-8d73f23c` (music.youtube.com, HTTP 200)

| category | pages | gold blocked | accuracy | recall | FPR | FP | FN |
| --- | --- | --- | --- | --- | --- | --- | --- |
| product | 52 | 2 | 98.1% | 50.0% | 0.0% | 0 | 1 |
| article | 48 | 6 | 100.0% | 100.0% | 0.0% | 0 | 0 |
| docs | 31 | 0 | 100.0% | — | 0.0% | 0 | 0 |
| listing | 25 | 3 | 100.0% | 100.0% | 0.0% | 0 | 0 |
| job | 35 | 0 | 91.4% | — | 8.6% | 3 | 0 |
| spa | 24 | 3 | 91.7% | 100.0% | 9.5% | 2 | 0 |
| challenge | 57 | 39 | 96.5% | 94.9% | 0.0% | 0 | 2 |
| all | 272 | 53 | 97.1% | 94.3% | 2.3% | 5 | 3 |

| data intent | value |
| --- | --- |
| labelled needles | 178 |
| gold: structured-data rung should succeed | 114 |
| rung claimed success | 94 |
| verdict correct | 88.8% |
| irrelevant success (claimed, gold says no / needle absent) | 0 |
| missed success (gold says data is there, rung fell to markdown) | 20 |

| extraction | value |
| --- | --- |
| pages with extraction labels | 110 |
| gold fields | 241 |
| LLM-free: gold value present in the cheap data rung's output | 61.4% |
| toolgen + extract | skipped: no LLM configured for this run |

## Fixture suites (`latest`, 2026-12-13)

Offline, hand-written fixtures; gated in CI against bench/baseline.json.

| suite | metric | value |
| --- | --- | --- |
| block-detection | accuracy | 99.1% |
| block-detection | precision | 98.0% |
| block-detection | recall | 100.0% |
| block-detection | fpr | 1.6% |
| block-detection | heldout.fpr | 3.9% |
| block-detection | heldout.recall | 100.0% |
| data-intent | verdictCorrectRate | 100.0% |
| data-intent | irrelevantSuccess | 0 |
| data-intent | missedSuccess | 0 |
| extraction-heal | correct | 31 |
| extraction-heal | wrong | 0 |
| extraction-heal | abstained | 7 |
| extraction-heal | netCorrect | 31 |
| extraction-heal | recall | 78.8% |
| toolgen-validity | badSelectors | 0 |
| toolgen-validity | fieldRecall | 66.7% |
| learning | learnedRate | 100.0% |
| learning | costRatio | 0.0215 |
| learning | staleWrong | 0 |
| learning | staleRecovered | 4 |
| tool-surface | defaultToolCount | 11 |
| tool-surface | defaultListBytes | 10142 |
| tool-surface | defaultBytesRatio | 0.2184 |
| tool-surface | allToolCount | 69 |
| perf | htmlToMarkdown p50 ms | 0.132 |
| perf | extractEmbeddedData p50 ms | 0.044 |
| perf | looksBlocked p50 ms | 0.138 |
| perf | runExtractTool p50 ms | 0.086 |

## History

Every result file found in bench/results/ plus the committed baseline, oldest first. Only the baseline is committed by default; other labels are local unless force-added.

| generated (UTC) | label | fixture block acc | fixture block FPR | fixture data-intent | fixture extraction net | learning learned | live block acc | live block FPR | live block recall | live data-intent |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-13 01:00 | baseline | 99.1% | 1.6% | 54.2% | 31 | 100.0% | — | — | — | — |
| 2026-12-13 04:57 | live-corpus | — | — | — | — | — | 97.1% | 2.3% | 94.3% | 88.8% |
| 2026-12-13 04:57 | latest | 99.1% | 1.6% | 100.0% | 31 | 100.0% | — | — | — | — |

## Methodology

**Capture.** `npm run bench:capture -- --list <file>` fetches each URL once with plain HTTP through the product's egress-guarded fetch (public addresses only), using a descriptive user agent that names the project (`HyperCrawlBench/1.0 ...`). robots.txt is fetched per origin and honoured for that token with the product's own robots parser; an unreachable robots.txt means do not crawl. Requests are spaced at least 1 s apart per host (longer when robots.txt sets a Crawl-delay). No cookies, logins, stealth, CAPTCHA solving or challenge waiting: whatever an honest automated client is served is what gets recorded, and a challenge page is kept as a blocked example. SPAs were also rendered once in a real browser through the product's browser layer, with stealth and challenge handling off.

**Storage and privacy.** Raw snapshots (scrubbed HTML, status, a short allow-list of response headers, cookie names without values, final URL) live in `bench/corpus/raw/`, which is gitignored and never published. E-mail addresses, phone numbers, JWTs, cloud keys, CSRF/nonce/session tokens and credential query parameters are scrubbed before anything touches disk. Only `bench/corpus/manifest.json` is committed: URL, category, capture time, status, content hash and gold labels with their derivation. This page contains metrics only.

**Labels.** Every page was labelled once. `bench/live/label.ts` proposes labels from the page itself with documented rules that do not use HyperCrawl's detection or extraction code (status codes, block-page titles, vendor challenge markers on near-empty pages; JSON-LD, inline JSON state and microdata; main-content headings), every proposal was reviewed by hand in a table, and corrections are recorded with a reason in `bench/corpus/label-overrides.json`. Each label carries its derivation in the manifest. Blocked means the response is not the requested content because of bot protection, rate limiting or an auth wall; an empty SPA shell or an unsupported-browser notice is not a block. A data-intent needle is a specific string visible on the page (a JSON-LD name/headline/title, the main heading, or the page title for client-rendered pages); its gold is success when that string appears in the page's machine-readable data (JSON-LD, inline JSON state including Next.js/Remix payloads, or microdata), else not. Extraction gold is 2-4 short fields per page (JSON-LD values checked to be visible on the page, prices next to a currency sign; or the main-content h1 and first h2).

**Blind set.** The corpus is never used to tune block detection, data-intent or extraction. After the first scored run two bugs in the labeller's own rules were found (HTML entities in JSON-LD were not decoded; Next.js RSC payloads were not recognised as inline JSON) and fixed; re-running the rules changed 4 data-intent labels. No label was changed by hand to agree with a prediction.

**Suite.** `BENCH_LIVE=1 npm run bench -- --suite live` reads the snapshots (no network) and runs `looksBlocked(html, status)`, the data waterfall with the intent-aware success predicate, and, only when an LLM is configured, toolgen + `runExtractTool` against the gold fields. Without an LLM the suite still reports whether the gold values appear in the cheap data rung's output. The live suite is not gated in CI (the corpus is not in git); `--gate` only compares it when both runs used the same corpus.

## Caveats

The corpus is one capture on one day from one network location with an honest bot user agent; sites change, and a browser-like UA or a residential IP would see different blocking. Category sizes are small (24-57 pages), so per-category rates move a lot with one page. Several hosts contribute more than one page (ATS boards, Shopify stores, news sites), so pages are not independent. Some sites refused via robots.txt and are absent, which biases the challenge category toward sites that allow crawling. The `challenge` category is the set of sites expected to protect themselves; its gold comes from what they actually served, and some served normal pages. The LLM-free field recall is optimistic for JSON-LD-derived fields (the cheap rung reads the same JSON-LD) and pessimistic for DOM-heading fields; it is not a substitute for the toolgen extraction score, which needs an LLM key. Labels were written by one reviewer with rule assistance; borderline cases (unsupported-browser interstitials, SPA shells, passive challenge scripts) are documented in the overrides file.
