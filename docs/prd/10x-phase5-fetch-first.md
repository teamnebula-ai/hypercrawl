# Phase 5 S1: fetch first

`hypercrawl_crawl` fetches the page with a plain HTTP GET first and renders it in a browser only when the
fetched page is not good enough. The acceptance check is `packages/core/src/fetch-first.ts`.

## Acceptance check

A fetched response is served (`via: "fetch"`) only when all of these hold; otherwise the crawl takes the
render path exactly as before (`via: "render"`):

1. HTTP status 200-399.
2. HTML content type (`text/html`, `application/xhtml+xml`; a missing type is accepted when the body starts like HTML).
3. `classifyPage(html, status, {rendered: false})` (workstream S4) says `content`: not a bot block, app shell,
   sign-in wall, soft 404 or empty body. The server also runs its crawl body checks (challenge markers, WAF denial)
   and renders instead when they refuse the page.
4. No video player in the markup (the render path attaches transcripts and frames; kept unchanged).
5. (The classifier is injectable: `classify`.)
6. At least `FETCH_FIRST_MIN_TEXT_CHARS` (400) characters of main text after the render path's markdown conversion
   (link targets and image syntax not counted).

## Threshold (dev corpus, 272 snapshots, plain-fetch HTML)

| min text chars | accepted | gold read key present | gold read key missing |
| --- | --- | --- | --- |
| 0 | 59.9% | 144 | 6 |
| 100 | 59.2% | 144 | 5 |
| 400 | 56.3% | 144 | 5 |
| 1000 | 55.1% | 142 | 5 |
| 1500 | 51.1% | 134 | 3 |

The text threshold barely matters between 100 and 1000: the rest of the check (status, block, shell, video)
removes the thin pages. 400 sits in the flat region, above boilerplate-only pages. The five accepted pages
whose gold key is missing are conversion misses (the key sits in chrome the markdown conversion drops), which the
render path shares.

## Scope and exclusions

Fetch first applies to the default markdown read: it is skipped when `actions`, `waitUntil`, `backend`,
`headless`, `includeData` or `format: "html"` is given, for LinkedIn and platform-provider hosts, and when an
egress proxy is configured (the deployment has chosen to hide its own IP). `fetchFirst: false` on the call, or
`HYPERCRAWL_FETCH_FIRST=0`, turns it off. Result: `_meta.via` on the MCP result (`"fetch"` or `"render"`), with
`_meta.fetchFirst` giving the reject reason on a render.

## Phase 6 F1: the data intent fetches first too

`hypercrawl_acquire` (the waterfall's tier 1) now runs its cheap rungs on one plain GET of the page before
any render, with the same eligibility and acceptance as `hypercrawl_crawl` (`judgeFetched`, then the crawl
body checks as a veto; skipped for `backend` / `headless`, platform routes, stored logins, residential-only
hosts, an egress proxy, `fetchFirst: false`, `HYPERCRAWL_FETCH_FIRST=0`).

Order inside tier 1 is unchanged: learned API replay, then on the fetched page hydration / JSON-LD records
that carry the data, then the needle verified in the main text (`text-verified`, lower confidence). Only when
none wins, or the fetched page is not acceptable, does the browser render and the same rungs run on it. The
outcome says which path produced the page: `served: "fetch" | "render"` (absent for an API replay).

Fixed per-request overhead removed:

- A host's first request no longer waits for the robots.txt `Crawl-delay` lookup (it ran serially before
  the page GET, p50 133 ms). The lookup starts at once; a second request to the host waits for it and is spaced by
  the longer of our delay and the site's, so same-host spacing and Crawl-delay hold from the second request on.
  Robots lookups were already cached per origin for an hour.
- The plain fetch keeps a page for 30 s per URL (16 entries), so `crawl` then `acquire` of one URL is one request
  and one throttle slot.
- One HTML to markdown conversion per document across the acceptance check, the body check and the result.

Known cost: a win served from the plain fetch has no browser network capture, so it cannot learn a replay API
from that visit; the learning loop learns from a rendered visit only.
