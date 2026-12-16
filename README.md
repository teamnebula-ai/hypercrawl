# HyperCrawl

## HyperCrawl 10x upgrade

The new default MCP surface groups tools into eight verbs and keeps
`hypercrawl_linkedin_read`. For clients that still use individual tool names,
set `HYPERCRAWL_TOOLSETS=legacy` or `all` before rollout. Model-backed tools
require both `HYPERCRAWL_LLM=1` and a configured provider. Review migrations
0027–0031 and the tenant policies before enabling the new database features.

See the [upgrade guide](docs/USAGE.md), [architecture](docs/ARCHITECTURE.md),
[upstream benchmarks](docs/prd/README.md) and [configuration](docs/CONFIG.md).
The benchmark results describe upstream runs. The deployment instructions
below apply to Team Nebula.

### Git upstream

In a fresh clone, keep `origin` pointed at `teamnebula-ai/hypercrawl`. Run
these commands once to fetch the private 10x repository and its PR heads.

```sh
git remote add -t main upstream https://github.com/ajsai47/hypercrawl-10x.git
git remote set-url --push upstream disabled://fetch-only
git config --add remote.upstream.fetch '+refs/pull/*/head:refs/remotes/upstream/pr/*'
git config remote.upstream.tagOpt --no-tags
git config remote.pushDefault origin
git fetch upstream
```

After that, `git fetch upstream` refreshes `upstream/main` and
`upstream/pr/<number>`. The separate public OSS sync stays in place.

The [GitHub workflow](.github/workflows/upstream-10x.yml) runs hourly and on
demand from Team Nebula’s `main`. It needs an Actions secret named
`HYPERCRAWL_10X_READ_TOKEN` with Contents and Pull requests read access
to the source alone. Keep that credential in GitHub. The destination uses
its own workflow token. The source account controls webhook installation,
so this workflow fetches changes from GitHub without a local scheduler.

Each open PR, including a draft, publishes to a **public** review branch
named `upstream/10x/pr-<number>`. The `upstream/10x/main` review branch also
captures direct pushes and PRs merged between runs. The workflow leaves
closed PR branches for review. It never merges, deploys or opens PRs.
Open a Team Nebula PR for the branch you want to integrate. Check the source
SHA in the commit title before reviewing. The workflow recalculates the
configuration table totals when only that generated count conflicts.
Other conflicts, manually edited heads and unsupported paths or modes
need manual review in the Actions run.

The first import ends at `9d540bed`. Advance `IMPORTED` in
`scripts/ci/upstream_10x.py` only after integrating another main snapshot.

## Team Nebula deployment

Self-hosted, cookie-aware web-automation engine. Turns any website into callable MCP tools
(DOM-selector based), runs them headlessly with stealth on our own servers, and pulls live
auth cookies on-demand from a real logged-in browser. Internal NEB tool — platforms run on
native engines, with the existing Apify adapter retained temporarily as a fallback until its
removal lands with the remaining code changes.

Status: production on the `hypercrawl-vm` GCE VM (Caddy auto-TLS + Firebase-Auth gate, `hypercrawl.service`). Capabilities: the `acquire()` capability ladder (`hypercrawl_acquire` — API replay/hydration → learned tool → DOM agent → set-of-marks → vision → specialist), multi-page discovery (`hypercrawl_map`, `hypercrawl_crawl_site`), cross-crawl change tracking (stateless `previousHashes` or DB-backed `track` streams, both intents), web search (`hypercrawl_search`), plus HTTP MCP transport, block-aware search with proxy-exit rotation, and ProxyPool. See `docs/USAGE.md` (tools) and `deploy/gcp/README.md` (deploy/update — includes the required `npm install` + `npx playwright install` steps).
LinkedIn uses the signed-in Chrome profile through Collector. When the Collector is offline, `hypercrawl_linkedin_read` reads through the tenant's own LinkedIn profile on the server (`source: "vm-profile"`), set up once with LinkedIn guided login or the Collector's **Save LinkedIn login** (which shares the Chrome session with the server). See [connect LinkedIn](docs/linkedin-current-profile.md); LinkedIn cookies never go into the session store or account pool. Server-profile reads return only the page's main content, like the Collector; a page still over 2 MB of HTML (1 MB of text) is trimmed and marked `truncated: true` instead of failing. A Sales Navigator member-ID profile link (`/in/AC…`) is followed to the member's named profile, and the read returns that `/in/<slug>/` URL, so Sales Navigator exports can be turned into ordinary profile URLs for enrichment. Collector needs no settings for hosted saves: the team installer bundles the hosted server URL and the teammate's key as `hosted.json`, and the extension uses it while its Settings are empty (see `packages/extension/README.md`).

**LinkedIn without IPRoyal.** When Chrome is not connected, the Collector can read named profiles and
companies through [linkedin-mcp-server](https://github.com/stickerdaniel/linkedin-mcp-server) on the same
Mac (`source: "local-browser"`), over the Mac's own connection. It stays off until `linkedinMcp` is set in
`collector.json`. See [setup](docs/linkedin-current-profile.md#the-macs-own-linkedin-browser-no-proxy).

Self-hosted, cookie-aware web automation for crawling, extraction and MCP tools. HyperCrawl combines rendered browsers, reusable extraction templates, a budgeted acquisition ladder and configured platform providers. Authenticated operations use the session and account capabilities available to the selected entrypoint.

The repository includes HTTP and stdio MCP entrypoints, a `/v1` REST facade, site discovery, change tracking, search and proxy-aware recovery. LinkedIn uses the current Chrome profile through Collector; other native social routes depend on provider credentials, proxy configuration and account/session state. See [usage](docs/USAGE.md) and the [GCP deployment guide](deploy/gcp/README.md).

Production is the VM at `https://mcp.hypercrawl.teamnebula.ai` (ENG-2096). Cloud Run `hypercrawl` in `teamnebula-ai` is deleted. The identity copy is already applied: a dry run on 2026-12-10 inserted nothing and reported no conflicts. `scripts/merge-cloudrun-into-vm.ts` stays a dry run unless given `--apply`. The checked caller hosts and the cutover record are in [deploy/README.md](deploy/README.md#merging-cloud-run-into-the-vm-eng-2096).

The service-role database client detects Neon pooler URLs and uses the matching
direct endpoint because Neon rejects startup `options` on pooled connections.
The app client remains pooled and applies its tenant role inside each request
transaction.

The [source guide](.nebbywiki/README.md) describes reviewed source revision `2d3ab3d9c627de13a78398e821445493ca401356`, covering setup, package boundaries, acquisition, APIs, persistence and operations. Maintainers should refresh the relevant pages and snapshot SHA when those contracts change. The guide records source behavior; verify the running revision and requested data path before claiming deployment or delivery success.

The GCE deployment configuration includes guest-network recovery and a 2300 MiB crawler memory ceiling. Consult the deployment files and running host to assess its current configuration and health.

## Hosted browser sign-in limits

A saved login refuses a bare public suffix (for example `co.uk` or `com.au`) or a single-label host, before any cookie is read. The built-in list is conservative, not the full Public Suffix List. Every browser session closes 20 minutes after it opens, even while it is in use, so a sign-in tab cannot stay alive past its promised window.

## Search provider lookup

Provider names are looked up as own properties only, so inherited object names such as `constructor` never resolve to a provider. Search budget values are whole milliseconds: a fractional or sub-millisecond setting falls back to the default instead of disabling the budget.

## Anonymous public page reads

`hypercrawl_crawl_public({url})` returns markdown through an anonymous HTTP GET,
with an 8-second deadline and a 2 MiB response limit. It accepts only a URL,
rejects nonpublic destinations and nondefault ports, validates DNS at the socket,
and follows only same-host redirects (including the `www` variant) without HTTPS
downgrades. Empty, unreadable, or challenge responses fail explicitly.

This MCP tool never loads saved sessions, runs page scripts, uses the browser or
its recovery providers, or records crawl/cache state. It uses the existing MCP
authentication. Callers requiring public read-only access should detect this tool
in `tools/list`; its absence must not fall back to `hypercrawl_crawl`.

REST clients use `POST /v1/crawl/public` with exactly `{"url":"https://example.com/"}`.
The existing `crawl` key permission applies, and the OpenAPI operation ID is
`post_v1_crawl_public`. It uses the same reader and returns `{url, markdown}`;
invalid/unsafe input returns 400 and unusable upstream content returns 502.

## X reads take a direct or protected route

HyperCrawl reads X one of two ways, chosen per read.

- **Direct:** a logged-out browser on the server's own address with no proxy. It uses no proxy data and puts no account at risk. The public page shows only the 5 newest posts, including any pinned one, and the profile header.
- **Protected:** the signed-in pool account on its exit (`HYPERCRAWL_NATIVE_PROXY_X_COM`). It can see more, and its data is metered.

JEV chooses when `JEV_OPENROUTER_API_KEY` is set on that deployment. With no key, a failed call or an unsure answer, the read goes direct. If a direct read finds nothing, JEV is asked again, and the read stops unless JEV confidently says protected. Pass `purpose` to `/v1/platform` or `hypercrawl_platform` to say what you need, such as "need posts from 2024".

Account checks, posting and logins never ask. They stay on the account's exit. Decisions log a `[hypercrawl:read]` `route` line, and direct reads a `read` line.

A crawl or acquire of an X page uses the same two routes and nothing else: no residential rung, no unblocker and no saved login. A URL for one post reads that post's own page. Pages the reader cannot address, such as search, fail with a clear error. A crawl that passes `actions` still drives the real page. The protected route needs a usable pool account. Without one the read returns nothing, because a logged-out read on the proxy shows no more than the direct route.

## Reads log the data they use

Every browser page opened for a platform read logs a `[hypercrawl:read]` line with its route, URL, bytes downloaded and time taken. The route is `protected` for a signed-in account, `proxied` for a logged-out page on a proxy, and `direct` for a logged-out page with no proxy. Search the logs for that tag to see what is using metered proxy data.

### Every IPRoyal page logs who used it and how many bytes

IPRoyal auto top-up buys 1 GB whenever the balance drops below 1 GB, so every byte
through it costs money. Any page or fetch that goes through an IPRoyal exit now logs
one `[hypercrawl:proxy-bytes]` line, whatever opened it: a crawl's residential retry, a
native capture, a signed-in account capture, a browser session, or a robots.txt fetch.
The line names:

- **who**: `tenant`, and `tool` (the MCP tool, the REST `METHOD /path`, or `run:<kind>`);
- **what**: `feature` (`residential_rung`, `native_capture`, `account_capture`,
  `browser_page`, `page_fetch`, `robots`) and `route` (`residential`, `pinned`, `pool`);
- **why**: `reason` (`jev_protected`, `jev_unavailable`, `no_other_tier`,
  `required_social_host` for Instagram, X, Reddit and LinkedIn, `no_gate`, `gate_error`,
  `native_proxy`, `signed_in_account`);
- **how much**: `host`, `bytesDown`, `bytesUpEstimate`, `requests` and `measured`.

`measured: "cdp"` means Chrome counted every response the page received (headers and
compressed bodies, redirects included). It does not see TLS overhead, service workers
or out-of-process iframes, so IPRoyal's own total runs a little higher. `body_estimate`
(robots.txt) counts the body only. `none` means the page could not be metered (no
Chrome DevTools session), so the line records the page but no bytes. Upload is always
an estimate: URL, request headers and post body.

To add the lines up per day and workload:

```bash
gcloud logging read 'textPayload:"[hypercrawl:proxy-bytes]"' --project teamnebula-ai --freshness 7d --format='value(textPayload)' | npx tsx scripts/proxy-bytes-rollup.ts
```

On the VM, pipe `journalctl -u hypercrawl.service --since "7 days ago"` into the same
script. Compare the total with IPRoyal's dashboard (Residential, My Statistics).

## Keeping IProyal GB low (X + LinkedIn)

Pay-per-GB residential burns fastest when Chromium downloads images, fonts and video
through the sticky exit, or when the same credential is also used for general crawl
escalation. The intended split:

| Role | Config |
|---|---|
| X protected / account login | `HYPERCRAWL_NATIVE_PROXY_X_COM` — sticky or dedicated ISP |
| LinkedIn server profile | sticky exit via `HYPERCRAWL_PROXIES` / account-proxy assignment |
| X public reads | direct (no proxy); JEV only escalates to protected when needed |
| LinkedIn day-to-day | Collector Chrome first; VM profile only as fallback |
| General crawl / WAF | direct → JEV decides on IPRoyal (`HYPERCRAWL_RESIDENTIAL_PROXY`) → `HYPERCRAWL_UNBLOCKER_*` |

Path-B social captures (and headless LinkedIn server-profile reads) abort `image`,
`font` and `media` before they load — Playwright via `page.route`, Puppeteer via CDP
`Network.setBlockedURLs` — so metered sessions keep the GraphQL/HTML bytes and drop
CDN weight. Optional `HYPERCRAWL_BLOCK_RESOURCES` does the same for other Playwright/
Puppeteer opens.

The IPRoyal (residential) rung of the crawl ladder loads pages lean: it drops images,
fonts, media and known tracker, chat and consent hosts (`LEAN_LOAD_BLOCKED_HOSTS` in
`packages/core/src/browser.ts`), and never touches captcha or challenge hosts. A
tracker host is kept on its own site. If the lean page still looks blocked, the rung
retries once unfiltered. The rung remembers what that retry showed: a host where only the full load
worked loads in full for 6 hours, and a host where the full reload was blocked too (Zillow on most IPRoyal exits, about 770 KB per load either way) skips the
retry for 1 hour, since a second paid load would be blocked the same way. A call that passes
`actions` loads in full. Measured direct on
2026-11-27, this cut a heavy event page from 8.6 to 5.3 MB and a Wix site from 3.7 to
2.9 MB with the same visible text; pages whose weight is their own code (Brave Search)
barely change. On Puppeteer only the tracker hosts are filtered. Prefer a dedicated ISP IP for sticky accounts over rotating
residential GB when the platform accepts it.

## Profile and browser self-cleaning

Server browser profiles grow Chrome caches without bound. On `hypercrawl serve`,
`createProfileCleanup` runs at startup and hourly:

1. Sweeps leftover Puppeteer/Playwright temp profiles under the system temp dir
   (`browser-temp-cleanup.ts`) that are idle, owned by this user, and older than
   `HYPERCRAWL_BROWSER_TEMP_MAX_AGE_HOURS` (default 24h; 1h when the disk is low).
2. Trims cache directories inside saved profiles (`Cache`, `Code Cache`, `GPUCache`, …)
   when total profile bytes exceed `HYPERCRAWL_PROFILE_BUDGET_BYTES` (default 4 GiB)
   or free disk falls below `HYPERCRAWL_PROFILE_MIN_FREE_BYTES` (default 2 GiB).
3. Evicts whole idle profiles unused for `HYPERCRAWL_PROFILE_IDLE_EVICT_DAYS`
   (default 30), never one in use or saved in the last 7 days.
4. Caps any single profile's caches at `HYPERCRAWL_PROFILE_CACHE_CAP_BYTES`
   (default 150 MiB).

`/health` and `/v1/health` expose `profiles` / `profileStorage` so a deploy can see
the last cleanup result. This is disk hygiene for the VM, not IProyal billing —
bandwidth savings come from the routing and resource-blocking rules above.

## The health probe can fail, and how to verify a deploy

Small HTML pages with readable paragraph content do not require a heading to
pass the anti-bot detector. This avoids challenge polling and proxy escalation
for paragraph-only notices such as `example.com`, keeping ordinary crawls within
short connector read windows. Explicit challenge markers and blocking HTTP
statuses retain their priority; empty, hidden, and short placeholder paragraphs
still count as contentless stubs. Run `npm test -- packages/core/src/paragraph-page.test.ts`
to check the detector, challenge waiter, and escalation path.

Public HTTP reads (`hypercrawl_crawl_public`, `POST /v1/crawl/public`) run no scripts, so they
refuse a page whose text only appears after its JavaScript runs (`APP_SHELL`). Two kinds of page
are read, not refused: server-rendered React pages that stream their text inside
`<div hidden id="S:0">`, such as `lanl.gov`, and short notices with a real paragraph and one
script file, such as `example.com`. Run `npm test -- packages/core/src/page-class.test.ts` to check
the rules.

`GET /v1/health` used to answer a hardcoded `{ok: true}`. It proved the process
held a listening socket. Nothing else.

On 2026-09-10 that probe stayed green through a total outage. The IPRoyal proxy
account had started answering every CONNECT with `407 Proxy Authentication
Required`, and since every browser fetch routes through that pool, each
navigation hung until Playwright's 30s timeout fired. Measured on hypercrawl-vm
that day: `https://example.com` took 30.5s and returned nothing, DuckDuckGo 22.8s,
Brave 30.6s, Bing 30.7s, one `acquire` of `example.com` 383s ending `blocked:
true`. `/v1/search`, `/v1/crawl` and `/v1/acquire` were all dead. `/v1/health`
answered `{"ok":true}` in 18ms throughout, so a research fan-out spent its whole
budget before anyone looked closer.

Liveness and readiness are now separate endpoints, because they answer different
questions:

```
GET /v1/healthz   -> { ok: true, status: "alive" }        # is the process up
GET /v1/health    -> per-subsystem report, 200 or 503     # can it serve requests
GET /health       -> same report as /v1/health            # the plain shim
```

A healthy box looks like this:

```json
{ "ok": true, "status": "ok", "version": "0.2.0",
  "checks": {
    "egress":  { "status": "ok", "detail": "egress proxy 81.22.139.34:12323 tunnels", "latencyMs": 210 },
    "searxng": { "status": "ok", "latencyMs": 740 },
    "search":  { "status": "ok", "detail": "4 recent search request(s) succeeded" },
    "crawl":   { "status": "ok", "detail": "2 recent crawl request(s) succeeded" },
    "acquire": { "status": "unknown", "detail": "no acquire traffic in the last 10m" } } }
```

The 2026-09-10 outage looks like this, and returns **503**:

```json
{ "ok": false, "status": "down",
  "checks": {
    "egress": { "status": "down",
                "detail": "egress proxy 81.22.139.34:12323 rejected our credentials (407); rotate the proxy account password" },
    "crawl":  { "status": "down", "detail": "last 3 crawl request(s) failed: page.goto: Timeout 30000ms exceeded." } } }
```

Two kinds of check feed it, split by what they cost to run:

- **Active probes** run on the request. `egress` opens one CONNECT tunnel through
  the first entry of the proxy pool and reads the status line, which caught the
  407 above in 215ms. `searxng` asks the configured node for one JSON query. Both
  are cheap enough to poll, and the whole report caches for 10s so a monitor
  hitting it every second cannot turn into a CONNECT storm against a metered
  proxy.
- **Passive observation** covers `search`, `crawl` and `acquire`. Driving a real
  browser costs seconds and paid bandwidth, so synthesizing one on every poll
  would be worse than the outage. Instead each handler records how its real
  traffic went, and health reports the last 10 minutes of it. Every request
  failing reads `down`; a mix reads `degraded`; no traffic reads `unknown`.
  A valid SearXNG answer whose rows are off-topic for the query stays `ok`.
  An empty body the caller refused, invalid JSON, a transport failure, or
  unresponsive engines with zero rows reads `down`.

`unknown` is deliberate. An idle path has shown you nothing, and calling that
`ok` is the exact bug this section exists to describe. `unconfigured` is likewise
distinct: if you set no proxy, nothing about your proxy is broken.

`egress`, `search`, `crawl` and `acquire` are the critical checks. Any of them
`down` clears `ok` and returns 503. A `down` `searxng` reports `degraded` and
keeps `ok` true, since the public engines still exist.

**Distinguishable failure modes on `/v1/crawl` and `/v1/acquire`.** Both
endpoints now return a machine-readable `code` alongside the human `error`
when they cannot serve a request, so a caller can filter without grepping the
message. See `docs/error-codes.md` for the full table (CHALLENGE, TIMEOUT,
BLOCKED_403, BLOCKED_429, UNREACHABLE, EMPTY, UNKNOWN, NO_PROVIDERS). The success shape
(`{url, markdown}` etc.) is unchanged.

**Verify a deploy with `/v1/health` and read `ok`, not the HTTP status alone.**

HyperCrawl's process-level health endpoints are necessary but not sufficient. `/v1/healthz` proves liveness, while `/v1/health` reports readiness and recent subsystem outcomes. Neither endpoint alone proves that a fresh crawl uses the configured proxy pool.

For an operational contract check, run `deploy/gcp/hypercrawl-contract-probe.sh` **on the HyperCrawl VM** with `HYPERCRAWL_URL` and a tenant `hc_` API key in `HYPERCRAWL_REST_TOKEN`. The legacy 64-character REST secret only authorizes older routes and returns 401 on `/v1/crawl`. The probe checks both health endpoints, performs a real crawl of `api.ipify.org`, compares its egress with direct **VM** egress, and exits non-zero on proxy bypass. Do not run its direct-IP comparison on Hermes or another host: those hosts have different egress. The script prints only stable status fields, never credentials or IP addresses. The extractor accepts structured data and markdown-wrapped JSON responses.

The probe deliberately does not mark a crawl successful merely because the HTTP service answered 200. A proxy 407, a dead upstream, a crawl timeout, or direct-IP egress is a failure.
The old runbook step, `GET :9967/health -> {"ok":true}`, confirmed a socket:

```bash
curl -sS -f http://127.0.0.1:9967/v1/health | jq .
# non-zero exit = a critical subsystem is down; `checks` names which one
```

Then exercise the path you care about, because readiness on a freshly restarted
box reports `unknown` for every data path until real traffic arrives:

```bash
curl -sS -H "Authorization: Bearer hc_..." -H "content-type: application/json" \
  -d '{"query":"specialty coffee roaster"}' http://127.0.0.1:9967/v1/search
```


## Startup capability report

`hypercrawl serve` prints capability configuration to stderr before opening its
transport. `hypercrawl doctor` includes the same report. The report names armed
and inert subsystems and configuration keys without printing credentials.

| Capability | Configuration admission |
| --- | --- |
| Native capture | Dedicated native proxy, general proxy, then shared list or template pool |
| Rotation pool | Nonempty list entries, or a template with `{session}` and a finite pool size of at least one |
| CAPTCHA solver | CAPTCHA API key present |
| Residential escalation | Residential proxy present |
| Account pool | Database URL present |
| Browser sandbox relaxed | Any nonempty sandbox flag, matching Chromium launch behavior |

An explicit proxy list takes precedence over a template. Template pool size defaults
to 10; invalid or sub-one sizes leave the pool inert. The report follows the runtime
resolver, including pool-only native capture. It leaves the rotation cursor intact.

“Armed” describes configuration. It does not prove database/schema readiness,
provider authentication, proxy connectivity or a successful social-site login.
A retained Chromium sandbox is the default; the report does not advise disabling it.


## Artifact gap status

The August 2026 gap review produced five concrete items. Four now run through
existing HyperCrawl paths:

| Gap | Status | Production path |
|---|---|---|
| API-replay response cache | implemented | Successful replay payloads use a key that covers the URL, extraction schema, replay template, and tenant. HyperCrawl caches only public, bodyless GET templates with known-safe headers and no query string. Cookies, authorization data, API keys, tokens, signed parameters, request bodies, query parameters, and unknown headers bypass the cache. Configure `HYPERCRAWL_CACHE_TTL_MS`; `0` disables caching. `HYPERCRAWL_CACHE_MAX_ENTRIES` defaults to `200`. Wired into `hypercrawl_data` / acquire waterfall. |
| Extract-result cache | implemented | Warm `hypercrawl_extract` (and ladder extract) hits return typed fields without `fetchHtml`. Keyed by tenant + domain + tool + URL. `HYPERCRAWL_EXTRACT_CACHE_TTL_MS` preferred; falls back to `HYPERCRAWL_CACHE_TTL_MS`. Responses include `cached: true\|false`. |
| Self-healing extraction | implemented | Selector misses run the structural heal cascade first. When at least 30% of the stored fields still miss and an LLM generator is configured, HyperCrawl queues one regeneration job per tenant and tool. The bounded queue gives tenants separate worker capacity, limits retained HTML, and applies a one-minute cooldown. HyperCrawl binds recovery to the stored host and path, merges concurrent selector updates with optimistic locking, and promotes only extract tools that preserve the stored field contract and repair an original field on the captured page and an independent refetch. Proven selector heals persist even if regeneration fails. Recovery passes its deadline signal into promotion, and the service database pool caps connection wait and SQL execution time. |
| Deep fingerprint evasion | implemented | Browser contexts use the supported init-script layer in `packages/core/src/stealth.ts`: coherent rotating device profiles, Canvas and audio noise, WebGL vendor/renderer masking, WebRTC leak blocking, screen/device properties, and browser shims. HyperCrawl does not claim that JavaScript or request headers can change Chromium's TLS fingerprint. |
| Unified prompt-to-data route | implemented | `POST /v1/analyze` accepts a prompt of up to 4,096 characters plus optional HTTP(S) sources. Without sources it reads the real `/v1/search` response and selects up to ten unique URLs. HyperCrawl fetches each source through a DNS-pinned transport that validates every GET redirect and rejects URL credentials or DNS answers in loopback, private, transition, link-local, multicast, or reserved ranges. The route returns `503` when that safe adapter is unavailable. Search discovery and source acquisition share a process-wide semaphore capped at three and honor client disconnects. The response retains at most 5 MB of results, and partial failures do not discard successful sources. HyperCrawl selects exact-URL learned tools from prompt terms or returns bounded prompt-relevant passages from the safe response body. A source with no relevant answer reports a failure instead of raw markdown. Output supports `json`, `markdown`, and `table`; OpenAPI documents the route at `/v1/openapi.json`. |
| Horizontal browser workers | deferred | Add remote workers after sustained queue depth, browser saturation, or customer latency proves that the current in-process claim queue cannot keep up. The run store already uses claim semantics that support that split. |

The REST façade checks per-route API-key scopes, validates request bodies, and
serves the same contracts through OpenAPI. Session state stays encrypted at
rest, and neither account routes nor cache keys expose credentials.

Example prompt-to-data request:

```bash
curl -sS https://hypercrawl.example/v1/analyze \
  -H "Authorization: Bearer $HYPERCRAWL_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"current product name and price","sources":["https://example.com/product"],"format":"json"}'
```

## A proxy outage does not count against an account

When the proxy refuses a signed-in read, for example because its balance ran out, the account's health stays as it was. The read stops at once and logs `proxy refused`. Two ordinary failed reads in a row still mark an account banned, because that usually means a dead session. An account already marked banned by an outage stays banned until `hypercrawl_account_verify` passes.

## Knowing whether a capture was authenticated: GET /v1/accounts

HyperCrawl's social providers can drive an authenticated account (a pooled
login pinned to a sticky residential exit) when the platform bans accounts
rather than IPs -- Instagram, X, Facebook. LinkedIn uses Collector page reads instead. When no healthy account
exists, capture falls back to anonymous browsing and every route still answers 200. Public profile data comes back, so it looks fine until something needs a
login.

`GET /v1/accounts` makes that visible: per-platform health counts and a top-level
`authenticatedCaptureAvailable`. It is authed and scoped (`accounts`), returns
credentials never (proxies by host only, session state not at all), and answers
503 -- not an empty pool -- when no registry is configured, because "no accounts"
and "no registry" are different facts to a caller deciding whether to prompt for
a login. `available` per platform is computed by asking the pool selector, not by
re-deriving eligibility, so it cannot drift from the policy that actually picks an
account.

Accounts are enrolled two ways. `hypercrawl_account_save` (MCP) CAPTURES a session
from a live browser and needs the Chrome Collector on the same host. `POST
/v1/accounts` ENROLLS a session the caller already holds -- a Playwright-shape
`{cookies, origins}` storageState -- and needs no Collector, which is how a
consumer like EngageMate (holding its own connected Instagram session) fills the
pool over REST. The session is encrypted at rest (`SESSION_ENC_KEY`, AES) and is
never returned. `DELETE /v1/accounts` removes one by `{platform, label}`. The live
pool on hypercrawl-vm currently holds zero accounts; these routes are how it gets
filled.

**Oversized cookies are dropped when a session is captured.** Chromium caps a
single cookie's name plus value at 4096 bytes, and CDP's `Storage.setCookies`
rejects the WHOLE batch with `Invalid cookie fields` if one entry breaks it —
so a single bloated cookie silently cost you the entire session on every later
crawl, while `hypercrawl auth list` still showed it as saved. Capture now filters
those out and names them: `skipped 1 cookie(s) over 4096 bytes: __cf_ob`. A
Cloudflare challenge blob is the usual offender and is not needed for auth.
Note this only fixes the cookie shape — a `cf_clearance` cookie is bound to the
IP and User-Agent that earned it, so a session captured on a laptop does not by
itself get a server past Cloudflare; that is what the residential proxy is for.

## Serper answers person lookups when SearXNG misses

Free engines throttle hypercrawl-vm's exits: on 2026-10-13 Bing sent
first-word-only results, DuckDuckGo sent challenge pages and Brave answered
429. SearXNG relies on Bing and DuckDuckGo, so name lookups such as
"Chris Cairns Skylight" failed. Set `HYPERCRAWL_SERPER_API_KEY` to add Serper
(paid Google results) right after SearXNG and
before the public engines. This direct fallback is billed when it runs. A managed
SearXNG node may itself use the same Serper service, as described below; that
route is also paid and is not an independent fallback.

Native MCP search follows the same fallback rule for an empty answer: the selected
`provider` is the first engine, not the only one. Each honest-empty engine runs once
without retrying proxy exits. A clean empty result requires the configured ladder
to finish with only empty answers; challenged, failed or untried engines keep the
response visibly incomplete. The returned `provider` and `providerAttempts` identify
which engines actually answered.

The key travels only in the `X-API-KEY` request header, never in a URL, so it
stays out of logs and error messages. A caller that asks for
`provider: "serper"` without a key gets a clear error, not an answer from
another engine. Without the key, search behaves as before.

## Private SearXNG is the first search engine, when configured

`HYPERCRAWL_SEARXNG_URL` points at a private SearXNG node, and search tries it
before any public engine. The node is private, but its upstream engines can
still rate-limit or challenge a datacenter IP. A listening SearXNG process is
not proof that those engines can answer a real search.

Two wiring details that are easy to get wrong, both learned by getting them
wrong here:

- SearXNG is fetched with a plain `fetch()`, NOT the browser-through-proxy path
  the public engines use. The residential proxy cannot route a loopback address,
  and a browser wraps a JSON body in `<pre>` so the parse fails. A private node
  needs neither.
- Its JSON output is off by default; the instance must set `search.formats:
[html, json]`, and the escalation asks for `&format=json`.

- **SearXNG needs its own outbound proxies, and they are not HyperCrawl's.** It
  is a metasearch front end: it queries Brave, DuckDuckGo, Google CSE and
  Startpage *itself*, from the node's own IP. `HYPERCRAWL_PROXIES` configures
  HyperCrawl's browser fetches and never reaches those requests. On
  hypercrawl-vm 2026-09-14 that left every engine suspended at once --
  `[["brave","Suspended: too many requests"],["duckduckgo","CAPTCHA"],["google
  cse","Suspended: too many requests"],["startpage","Suspended: CAPTCHA"]]` --
  and `/search` answered with an empty result set that read as "no hits".
  `deploy/searxng/install.sh` now writes an `outgoing.proxies` pool into
  `settings.yml` from `HYPERCRAWL_SEARXNG_PROXIES`, else `HYPERCRAWL_PROXIES`,
  else `HYPERCRAWL_RESIDENTIAL_PROXY`, and **regenerates that block on every
  run** between markers. Re-run the installer after changing the pool; the old
  script only wrote `settings.yml` when absent, so a deployed node kept its
  proxy-less config forever. Measured on the VM: the same query went from 0
  results to 20 relevant ones. Proxy URLs carry credentials and live only in
  `settings.yml` (mode 600, owned by `searxng`) -- never echoed, never committed.

When `HYPERCRAWL_SEARXNG_URL` is unset, search skips SearXNG entirely and behaves
exactly as below — and on a datacenter host that is not a graceful degradation.
Every public engine blocks the Cloud Run egress range, so `/v1/search` walked
all three, found each one blocked, and answered **HTTP 500** for every query.
Configuring the node is what makes the endpoint work at all there, which also
means `findSocialProfiles` and any other search-backed caller depend on it.

The TMN deployment runs one on `neb-ops-gcp` (`10.202.0.2:8888`), published to
the VM's INTERNAL address only, so it is reachable over the VPC — the same
private path the LLM shim on `:8646` uses — and closed to the internet. Its
`settings.yml` sets `search.formats: [html, json]` and disables the limiter,
which is bot protection meant for a public instance and would otherwise
throttle our own caller for looking like automation.

The separate HyperCrawl VM can use its managed loopback SearXNG when that VPC
address is unreachable. When the service already has `HYPERCRAWL_SERPER_API_KEY`,
its official JSON engine uses the existing Serper endpoint with header-only
authentication. This is paid Serper through SearXNG and shares the direct
fallback's vendor/quota. Without that key it retains best-effort public Google
CSE, whose public endpoint can refuse the host with anti-abuse 429s. Existing
scope and relevance filters still apply. Health polls perform no search; provider
readiness comes from recent real attempts, with idle/stale evidence `unknown`. See
[`deploy/searxng/README.md`](deploy/searxng/README.md) for installation and checks.

## Site mapping: path scope and the page cap

`hypercrawl_map` and `hypercrawl_crawl_site` share one discovery step. Two rules
govern what it returns:

- **`includePaths` / `excludePaths` match the URL pathname.** A pattern without `*`
  matches that path and everything beneath it: `"/3/tutorial/"` keeps
  `/3/tutorial/appetite.html`, and `"/blog/2"` drops `/blog/2/c` but keeps
  `/blog/20`. A pattern with `*` is a glob anchored to the whole pathname
  (`"/blog/*.html"`). Exclude wins over include. Until this fix a pattern without
  `*` had to match the pathname exactly, so `"/3/tutorial/"` returned only the seed.
- **`maxPages` caps the returned `urls` as well as the pages fetched.** Discovery
  admits every in-scope link and sitemap entry it sees, which can be far more than
  it fetches. The map keeps the first `maxPages` URLs in breadth-first order, so
  `count` never exceeds `maxPages`, and `stoppedReason` is `max_pages` whenever
  anything was cut (or `time` if the clock ran out first).

Tests: `npx vitest run packages/core/src/links.test.ts packages/core/src/traverse.test.ts packages/mcp-server/src/site-tools.test.ts`.

## Managing change-tracking baselines

`hypercrawl_crawl_site` with `track: true` stores one baseline per stream (the URL-to-hash
map of the last crawl). Three tools manage those baselines:

- `hypercrawl_track_list` lists the streams with their seed URL, intent, page count and last
  update, newest first.
- `hypercrawl_track_get` shows one stream's baseline. A baseline of up to 100 pages comes back
  whole; a larger one returns the first 100 URLs with `truncated: true`. Baselines hold hashes,
  not page bodies.
- `hypercrawl_track_delete` removes one stream, so its next tracked crawl starts fresh.

Each tool sees only the calling tenant's streams. A missing stream is an error, not an empty
success, and without a database all three say so rather than returning an empty list.

Tests: `npx vitest run packages/registry/src/snapshots-manage.test.ts packages/mcp-server/src/track-tools.test.ts` (needs Docker).

## Search escalates, and will not pass off a non-answer as an empty result

`/v1/search` walks the engines rather than trusting one. Things it refuses
to report as "no matches", each of which it used to:

- **A blocked engine.** `serpLooksBlocked` catches both shapes: a content-rich
  interstitial (Brave, Google) by marker, and a truncated error stub by size.
  DuckDuckGo fails the second way -- a 273-byte page with no chrome and no
  marker. The size floor is HTML-only, because a JSON provider's honest empty
  answer is `{"results":[]}`.
- **An engine that ignored `site:`.** Observed: Bing echoed the query in its
  title and returned ten organic results, none on the requested host, and a
  different unrelated set on each request through shared residential exits.
  `site:` is the one operator checkable from the results alone, so it is
  enforced; an engine that honours none of it is treated as unusable.
- **One engine's silence.** DuckDuckGo indexes `site:instagram.com` poorly and
  answers zero in ~2s; Brave returns twenty profiles for the same query. An
  empty result is only returned once EVERY engine agrees.
- **A metasearch node whose own engines all failed.** SearXNG answers 200 with
  `{"results": [], "unresponsive_engines": [["brave","Suspended: too many
  requests"], ["duckduckgo","CAPTCHA"], ["startpage","Suspended: CAPTCHA"]]}`,
  which reads as an honest zero if you parse the results and stop. That exact
  body came back on hypercrawl-vm on 2026-09-10. `unresponsiveEngines()` reads
  the field, and a JSON zero that names failed upstreams counts as blocked.
- **A result set that answers a different question.** The worst shape available,
  because it wears the costume of a real answer: on 2026-09-14 an
  "ATARC AI working group federal agency events" query returned ten well-formed
  organic rows about a *distance calculator*, and another returned
  Chinese-language pizza pages. Every row parsed cleanly, so `results.length > 0`
  read as success. `serpResultsOffTopic` rejects a set that shares no vocabulary
  with the query and the engine is treated as blocked. It is deliberately the
  weakest test that still catches this -- junk only when NOT ONE result carries
  ANY query term, across title, snippet and URL, and only for queries with three
  or more scoreable terms -- because a false positive here silently breaks
  working search, which is worse than the junk it prevents.

Search relevance also applies to one- and two-term queries such as `IANA` or
`python asyncio`. Every meaningful term must occur in the result title, snippet,
or destination host/path; echoed query parameters do not count. Mixed responses
are filtered and ranked before `maxResults` is applied.

Both REST and MCP search try Bing RSS and DuckDuckGo Lite with the exact query through the
bounded anonymous public HTTP fetcher before using its existing browser path.
These endpoints can recover site queries when a metasearch provider ignores the requested host.
Private DNS answers and redirects remain blocked; challenge pages continue
through the existing provider ladder within the same search budget (20 seconds
total and 6 seconds per engine by default).

### Search answers inside a budget

REST and MCP search filter each result before returning it. One relevant row
does not admit unrelated rows from the same response. Results with more query
evidence rank first. Among equal-evidence rows, an exact multi-term topic title
(without a publisher suffix) precedes related news; remaining ties keep the
provider's order. Explicit news queries still rank by their own terms. Queries naming one or more
models or devices require an exact identifier and a topic match when topic terms
are present, so an "M5 Max" deal or recipe cannot satisfy a flight query on
hardware words alone. Identifier-only comparisons such as "M5 Pro vs M4 Pro"
remain valid. Equal-score results keep their provider order, and Unicode normalization
preserves non-English evidence. MCP applies its requested `maxResults` after
filtering and ranking; REST defaults to five results and accepts positive integer
`maxResults` values up to twenty. When a provider returns only mismatched rows,
search keeps its existing blocked/fallback behavior.
Queries naming `IANA` or `Internet Assigned Numbers Authority` itself prefer
accepted results on `iana.org` (including its subdomains) before lexical mentions
or homonyms. Topic-specific queries keep the normal evidence ranking. This
preference never inserts a missing source, changes the provider query, or admits
a row that failed relevance or `site:` filtering.

Publisher-qualified topic queries can also recover an exact page missing from
SearXNG's first result set. An explicit publisher suffix in a result title must
match one end of the query, and two distinct result URLs must corroborate its
host. Only one unambiguous publisher/topic pair is eligible. For that pair, an
exact topic-title page on the same host precedes broader organization mentions.
If it is missing, MCP and REST make at most one extra request to the same
SearXNG node using `site:<observed-host> <topic>`, capped at three seconds and the
remaining search budget. Only exact topic-title rows on that host are added;
all existing relevance constraints still apply. Explicit query operators,
quoted phrases, context hints and other providers skip this recovery. A failed,
empty or irrelevant extra response preserves the original answer, with no
browser or paid-provider fallback. `topicRecovery` reports added rows, and
provider diagnostics mark the supplemental attempt as `topic_recovery`.

For queries with five or more useful words, at least one non-generic query term
must also appear in each accepted row. Broad overlap such as `running` and
`local` therefore cannot make an unrelated directory answer a query about local
LLMs, while a row containing a specific anchor such as `LLMs`, `offline`, or a
named device remains eligible.

Callers can pass a bounded `context` hint when a query is ambiguous. The search
ladder appends that hint only to provider retrieval, then uses title, snippet,
and destination context to select the strongest candidate. The original query
still controls site scope and hard model/device identifiers; generic brand pages
need more than a repeated name and a context match to qualify. This keeps
searches such as `loveholidays M5 Max flight` useful when an engine places the
model and topic in different parts of its result, while preserving the normal
result cap. REST and MCP reject context hints longer than 2,000 characters.

### Public search cache

REST search reuses successful, nonempty SearXNG answers for up to 30 seconds in
a bounded process-local LRU. The cache key includes the tenant, exact query,
context hint, provider preference, result cap, and active provider configuration,
so one caller's answer cannot leak into another tenant or ambiguous search.
Authentication and route permissions still run on every request. Send
`"cache": false` to invalidate the matching entry and force a fresh provider
request. Browser answers, provider failures, empty responses, and contextual
fallback answers are never cached; native MCP search remains uncached.

REST search responses include request-local `timings` and `providerAttempts`.
Timings cover cache lookup/storage, provider transport, and result filtering.
Each attempt reports only a provider name, outcome, duration, and row counts.
When the provider ladder cannot answer, HTTP 503 returns `SEARCH_UNAVAILABLE`,
`blocked: true`, a safe error message, and the same diagnostics. Query, tenant, URL,
credential, and provider-configuration values never enter this receipt.

The native `hypercrawl_search` MCP tool now returns the same safe receipt on
successful, blocked, empty, and configuration-error responses. Its timings also
cover optional result capture and request recording, so a slow scrape is
distinguishable from a slow provider. Provider attempts identify retries and
off-topic or cooldown outcomes without including the query, tenant, URLs,
credentials, or provider configuration.

Anonymous Bing and DuckDuckGo fallback now tries the provider's RSS/Lite route,
then its public HTML page, before opening a browser. Both responses must pass the
same site and relevance guards. These credential-free HTTP requests share half
of the existing engine slice, split so a hung primary endpoint cannot starve HTML;
the remaining half stays available to browser recovery. Expired requests are
aborted at the socket and an exhausted slice never starts another browser fetch.
`publicHttpAttempts` reports fixed route/outcome labels, timing and result counts
without URLs, queries, headers or raw upstream errors. An exhausted provider set
still fails explicitly; this does not turn outages into empty or cached success.

The ladder now carries a clock. It walks up to four engines and each public one
is a real browser navigation, so with the egress proxy dead on 2026-09-10 a
single query cost DuckDuckGo 22.8s plus Brave 30.6s plus Bing 30.7s and returned
nothing for ~85s. Every caller's read timeout fired first, so the failure reached
them as a bare `ReadTimeout`. The server knew which engines it had tried and why
each one failed, and never got to say so.

`HYPERCRAWL_SEARCH_BUDGET_MS` (default 45000) bounds the whole escalation and
`HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS` (default 20000) bounds any single engine.
The per-engine value does two jobs, because one engine is not one page load:
`deps.fetchHtml` is `fetchWithEscalation`, which climbs direct, then captcha,
then residential proxy, then managed unblocker. It goes to the browser as a
navigation timeout, which cancels a doomed page load, and the ladder also stops
waiting after the same interval so four tiers cannot spend four times the cap.
Run out of clock and the response carries `blocked: true` and an `error` naming what happened:

```
search exhausted its 45000ms budget before the engines agreed
(blocked or unreachable: brave, duckduckgo; out of time before: bing)
```

Running out of time never returns a bare `[]`. One engine reporting zero plus three
engines never tried is not agreement, and reporting it as an empty result would
be the same silent failure wearing a different hat.

The SearXNG rung also gets a timeout. Its `fetch()` had none, and it runs first,
so a node that accepted the connection and then hung would have hung the whole
request with no ceiling at all.

### JEV decides when a blocked crawl uses IPRoyal

Every crawl starts on regular routing. When the direct fetch fails or looks blocked and
`HYPERCRAWL_RESIDENTIAL_PROXY` is set, HyperCrawl asks JEV whether a residential IP is
is needed:

- **protected**: the site is blocking or banning the request as bot traffic, such as a
  Cloudflare, Akamai, DataDome or PerimeterX challenge, a captcha, a WAF Access Denied
  page, a 403 or 429 rate limit, a datacenter-IP refusal, or a reset after repeated
  requests. HyperCrawl retries through IPRoyal.
- **regular**: the page is refused for a reason a new IP will not fix, such as a login
  wall, a paywall, a real not-found or error page, or an empty page. HyperCrawl skips
  IPRoyal and goes to the managed unblocker, if one is configured.

IPRoyal runs only on a confident `protected` (confidence at least 0.8, with a gap of at
least 0.2 over the next choice). An unsure answer (a weak `protected`, a weak `regular`
or `needs_review`) skips IPRoyal and goes to the managed unblocker, because IPRoyal is
metered and the account auto-tops-up (decided 2026-11-26). Those requests log
`decidedBy: "default_unsure"` with `route: "regular"`. With no `JEV_OPENROUTER_API_KEY`
or a failed JEV call, the IPRoyal retry still runs, as it did before JEV was asked, so
a JEV outage never removes a tier. Instagram, X,
Reddit and LinkedIn never ask, because they must stay on IPRoyal. When the direct fetch
returned nothing and no unblocker is configured, IPRoyal is the only remaining tier, so
JEV is not asked then either. One confident answer covers the same host showing the same
block for 10 minutes, so a multi-page crawl asks once. JEV receives the host, path, page
title, page size and the list of matched block markers. When the direct fetch failed
before any page loaded, it receives the kind of failure (timeout, connection reset or
refused, DNS, TLS or aborted) instead. It also receives this host's recent history on
this server: how many direct and IPRoyal fetches worked or failed. That is what lets JEV
tell a slow page (a timeout on a host whose direct fetches usually work, so IPRoyal is
skipped) from a block (direct keeps failing, or IPRoyal recently got through, so IPRoyal
is used). The history lives in memory and starts empty after a restart. JEV never
receives the page body or the query string. Each decision is logged as a `[hypercrawl:proxy-route]` line with
the route, the answer, its confidence and its cost. The IPRoyal budget pause and reserve
checks still apply after JEV says protected.

### Optional JEV relevance review

HyperCrawl can ask JEV to review an ambiguous SERP after its deterministic
checks pass. The REST search façade and `hypercrawl_search` use the same adapter.
The adapter sends the query and at most ten bounded result summaries to the
JEV Decisions API. It never sends page screenshots or crawled page content.

Enable it only when the deployment has the dedicated credential and flag:

```sh
HYPERCRAWL_JEV_RELEVANCE=1
JEV_OPENROUTER_API_KEY=...
```

JEV uses `typesafe/jev-1.13` at
`https://openrouter.ai/api/alpha/decisions`. The SERP adapter uses the shared
bounded Decisions client, so its endpoint, credential, response validation, and
no-retry behavior stay consistent with other JEV judgments. A high-confidence, well-separated
`off_topic` result triggers the existing provider retry. A relevant,
`needs_review`, low-confidence, unavailable, or invalid response keeps the
deterministically accepted results. HyperCrawl does not use this credential for
generation, vision, extraction, or crawling, and it never retries an uncertain
JEV request.

### Optional JEV browser checkpoint

The visual browser loops can ask JEV for a bounded checkpoint recommendation before
each visual-model turn. The recommendation helps the visual model choose between
extracting, scrolling, opening the next item, expanding content, retrying a capture,
or stopping on a block. The deterministic policy accepts only a recommendation with
at least 0.80 confidence and a 0.20 probability lead over its strongest alternative.

Enable it separately:

```sh
HYPERCRAWL_JEV_BROWSER_CHECKPOINT=1
JEV_OPENROUTER_API_KEY=...
```

The checkpoint sends only bounded URL path, title, visible body text, headings,
interactive labels, the crawl goal, and a safe summary of the last action. It never
sends screenshots, form values, or browser coordinates. JEV cannot click, type,
submit, change permissions, or authorize an external action. Disable the flag for
authenticated or confidential pages unless that evidence flow has been approved.

The checkpoint is wired into both the Anthropic Computer Use loop and the Hermes visual
loop. `hypercrawl_acquire` and `hypercrawl_agent` pass the same opt-in judge to those
paths. The loop keeps JEV cost separate in `jevUsdSpent` and includes it in the
combined visual rung budget.
### A failure is never an empty list

`/v1/search` returns `{ query, provider, results }`, and when nothing could
answer it adds **`blocked: true` with `attempts` and a human-readable `error`**,
`results` being `[]`. That is the same shape `hypercrawl_search` documents on the
MCP side, so one contract describes both surfaces. An empty `results` *without*
`blocked` means the query genuinely had no hits. REST used to throw here, which
the façade rendered as a 500 carrying a prose string: callers could tell
something broke but not what, and nothing machine-readable distinguished "every
engine blocked" from "your query is bad".

### `provider` pins the engine; it does not merely reorder

Omit `provider` and search escalates across engines. **Pass one and that engine
is the only one tried.** It used to be just the head of the ladder, so a blocked
engine fell through and the response echoed whoever answered -- requests naming
`duckduckgo` and `searxng` both came back `"provider":"bing"`. A caller
comparing engines was silently measuring one engine, and a caller pinning our own
SearXNG node was silently back on a public one. The `provider` echoed now always
equals the one requested; a pinned engine that cannot answer is reported blocked.

Blocked HTML engines are also **retried from the next exit** before the ladder
moves on, which the MCP path always did and REST never did. This matters more
than it sounds: measured across the VM's four residential exits on 2026-09-14,
exactly one got through to Brave (`HTTP 200`) while the other three were
rate-limited, so a single-shot attempt had a one-in-four chance on an engine that
was in fact reachable. An honest zero is *not* retried -- the answer is the same
from every IP, and burning the pool to rediscover it is the cost the zero-hit
case exists to avoid.

Bing's `ck/a?u=a1<base64url>` click wrappers are unwrapped to their destination.
Returning them verbatim gave callers ten `bing.com` strings, so anything
filtering on the target host matched nothing.

### Continuous integration

CodeQL (`.github/workflows/codeql.yml`) runs the `security-extended` query suite on every PR and push
to `main` when enabled. As of 2026-11-21 the workflow is disabled in the Actions tab, so no CodeQL scan runs. This repo is **private** and does not have GitHub Advanced Security enabled, so uploading
results to the code-scanning API is not available — the upload step used to fail at the very end of
every run and leave every open PR red on a check that could not pass. The workflow now runs the full
analysis but skips that upload (`upload: never`) and publishes the SARIF as a build artifact
(`codeql-sarif`) instead, so the scan keeps running and the check is green. To surface findings in the
GitHub Security tab, enable Advanced Security (Settings → Advanced Security) and set the analyze step's
`upload` back to `always`. CodeQL is not a required status check. The merge gate of one approving review is a team rule, not a GitHub setting: the branch protection API returns 403 for this private repo on the current plan, so GitHub enforces no required checks or reviews here.

Repository automation must preserve `AGENTS.md`, `CLAUDE.md`, and
`.claude/settings.json`. These files connect contributors to Team Nebula context
and select the repository's LangSmith project.

## Roadmap: native platform providers

Design approved 2026-08-07:
[`docs/superpowers/specs/2026-08-07-native-platform-providers-design.md`](docs/superpowers/specs/2026-08-07-native-platform-providers-design.md).

Three layers, replacing the Apify delegation in `packages/core/src/specialists.ts` with HyperCrawl's
own engines:

1. **Native platform providers** — Instagram, LinkedIn, TikTok, Reddit, X, beehiiv, Facebook, behind
   one `PlatformProvider` contract that returns **structured records** rather than the
   rendered-to-HTML payload the current specialist emits. The private-API loop this depends on
   (`recordApiTraffic` → `learnApiFromCaptured` → `replayApi`) already exists and is generic; only a
   per-platform mapper is new.
2. **Run primitives** — runs, schedules, datasets, webhooks on a Postgres claim queue
   (`FOR UPDATE SKIP LOCKED`), so an in-process executor can split into a separate worker unit
   without code changes. This is what makes scheduled recrawl → diff → alert possible.
3. **Ghost parity** — the full `gotghost.io` MCP surface, plus nine runtime gaps identified against
   the recon doc. Two of them (WebRTC and WebGL spoofing) were prerequisites for the account pool
   rather than cosmetic: without them, every pooled account leaks the same host IP and burns as a
   unit. Both are built. `packages/core/src/stealth.ts` (#22) strips ICE servers from every
   `RTCPeerConnection` so STUN cannot report the host IP, and answers the WebGL vendor and
   renderer queries itself. Since #193 those answers come from a fingerprint profile sampled per
   browser context (see [Fingerprint rotation](#fingerprint-rotation)). Pinning one profile to
   each pooled account is still open.

Requires a configured Postgres database. The checked-in GCP bootstrap does not provision one;
operators can supply `DATABASE_URL` through deployment configuration. The
[Milestone 0 design](docs/superpowers/specs/2026-08-11-hypercrawl-postgres-provisioning-design.md)
records the original Cloud SQL proposal and the later configuration findings.

### Implementation plans

The spec's nine milestones cover three independent subsystems, so they split into five plans. Each
ships working software on its own:

| Plan | Covers | Status | Blocked on |
|---|---|---|---|
| [1 — Platform provider contract](docs/superpowers/plans/2026-08-07-platform-provider-contract.md) | Structured `PlatformProvider`, LinkedIn migration, native beehiiv + Reddit, `hypercrawl_platform` | **implemented** | — |
| [5 — Ghost browser surface](docs/superpowers/plans/2026-08-07-ghost-browser-surface.md) | Session handle + 15 browser tools, `analyze`/`quality`, auth + ops tools, API-replay cache, self-healing extraction, deep fingerprint evasion, unified prompt-to-data API | written | nothing — DB-free |
| 2 — Run primitives | Runs, schedules, datasets, webhooks | not written | Postgres provisioned |
| 3 — Identity isolation + account pool | WebRTC/WebGL spoofing, sticky proxies, `platform_accounts` | not written | accounts + residential IPs sourced |
| 4 — Medium/hard natives | TikTok, X, Instagram, LinkedIn, Facebook | not written | Plans 1 and 3 |
| Plan                                                                                              | Covers                                                                                            | Status          | Blocked on                               |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------- | ---------------------------------------- |
| [1 — Platform provider contract](docs/superpowers/plans/2026-08-07-platform-provider-contract.md) | Structured `PlatformProvider`, LinkedIn migration, native beehiiv + Reddit, `hypercrawl_platform` | **implemented** | —                                        |
| [5 — Ghost browser surface](docs/superpowers/plans/2026-08-07-ghost-browser-surface.md)           | Session handle + 15 browser tools, `analyze`/`quality`, auth + ops tools, response cache          | written         | nothing — DB-free                        |
| 2 — Run primitives                                                                                | Runs, schedules, datasets, webhooks                                                               | not written     | Postgres provisioned                     |
| 3 — Identity isolation + account pool                                                             | WebRTC/WebGL spoofing, sticky proxies, `platform_accounts`                                        | **implemented** | — (per-account fingerprint pinning open) |
| 4 — Medium/hard natives                                                                           | TikTok, X, Instagram, LinkedIn, Facebook                                                          | **implemented** | —                                        |

Plans 1 and 5 are both database-free and mutually independent, so they can run in parallel.

Plans 3 and 4 shipped without separate plan documents, mostly through #193. The code is the
record: `packages/core/src/stealth.ts` and `fingerprint.ts` for identity isolation,
`packages/platforms/src/pool.ts` and the `platform_accounts` table for the account pool, and
`packages/platforms/src/providers/` for the natives.

### Platform providers (Plan 1, shipped)

`packages/platforms/` replaces the old `core/specialists.ts`, whose `fetch()` returned HTML — which
forced `rung-runners.ts` to set `data: html`, flattening structured records into prose. Providers now
return `records[]` (the product) plus an optional `html` rendering (the markdown path).

| Provider   | Engine                                                                                         | Capabilities                              | Short-circuits the ladder                      |
| ---------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------- |
| `linkedin` | **Collector** — page reads via `hypercrawl_linkedin_read`, else the tenant's server profile; structured platform API disabled | feed, profile, company, school, network pages | **yes** — requires connected Chrome or a server sign-in |
| `beehiiv`  | **native** — public RSS at `<origin>/feed`                                                     | posts                                     | no                                             |
| `reddit`   | **native** — public `.json` on any listing                                                     | posts, search, comments                   | no                                             |
| `luma`     | **native** — public event metadata + authenticated owned guest export + published contact info | events, guests, **contact (new 2026-08)** | no                                             |

`hypercrawl_linkedin_read` also reads one member's connections list (`/search/results/people/?connectionOf=["<member id>"]`, optional `network`, `page` 1-100) and returns `people[]` with name, headline, location, degree and profile URL, ten per page. Profile reads return that member's `connectionsUrl` when the list is visible. See [connect LinkedIn](docs/linkedin-current-profile.md#connections-lists).

The new `contact` capability returns ONLY explicitly published contact data (host/organizer emails,
public partner emails, official registration emails) found on event pages. This is categorically
different from scraping private member lists — it's for consented/public-facing outreach data.

Two entry points: URL-addressed through the `acquire()` ladder, and directly-addressed through the
`hypercrawl_platform` MCP tool — needed because "search Reddit for X" has no URL to match on.

**Reddit refuses the server's IP.** On 2026-10-10, `search.json` and `/r/<sub>.json` both
answered HTTP 403 from hypercrawl-vm. Reddit blocks unauthenticated `.json` from datacenter IPs,
and the reddit provider has no OAuth credential or proxy route to use instead. The provider used
to turn that 403 into a bare `null`, which `hypercrawl_platform` reported as "inapplicable input
or unavailable credential". A provider can now explain a `null` through `ctx.onUnavailable`, and
the tool reports the status and path, for example `reddit answered HTTP 403 for
/r/webscraping.json`. The acquire ladder still treats the `null` as "try the next rung". Making
Reddit work from the server needs a Reddit OAuth app credential or a residential route for
these requests. Neither exists yet.

`shortCircuits` is load-bearing. It marks a domain that WALLS normal crawling, which cold-starts the
ladder at rung 6. Setting it on a publicly-fetchable provider makes a single provider miss a hard
failure instead of falling back to the cheaper waterfall. A provider that routes by URL shape also
implements `capabilityForUrl()`, so the registry asks it what a URL means rather than guessing
`capabilities[0]`.

## LLM layer: Hermes with local Claude CLI failover

The autonomous DOM agent (acquire tier 3) needs an LLM. `HYPERCRAWL_LLM_PROVIDER`
selects it, and the two Hermes values differ only in what happens when Hermes is down:

| `HYPERCRAWL_LLM_PROVIDER`     | Behavior                                                                                                  |
| ----------------------------- | --------------------------------------------------------------------------------------------------------- |
| unset / anything unrecognized | Anthropic (`ANTHROPIC_API_KEY`)                                                                           |
| `hermes`                      | Hermes only (`HERMES_LLM_URL`). A failure fails the tier.                                                 |
| `auto`                        | Shim chain primary, then the local Cursor ask client.                                                     |
| `cursor`                      | Local Cursor agent. Needs `HYPERCRAWL_CURSOR_BIN` and `CURSOR_API_KEY`.                                   |

### Tool calls wrapped in prose

Hermes models answer in text, and the agent reads a JSON tool call out of each
reply. Some models, Grok among them, put a sentence before or after the call
(`I'll read the page.{"tool":"read_page","input":{}}`). The parser now finds the
last valid tool call in the reply instead of requiring the whole reply to be JSON.
A run that still ends on prose, with no `finish` call, is marked `prose`, and
`acquire` does not count it as extracted data for the `data` or `extract` goals.
Before this change, such a run returned the model's sentence as `data`.

### Transport resilience

The Hermes HTTP transport retries **transient** failures (thrown fetch — DNS,
reset, timeout — plus `429` and `5xx`) with exponential backoff and jitter,
default 2 retries, and applies a per-attempt `AbortSignal.timeout` (default 60s)
because `fetch` has no timeout of its own.

When every attempt fails before any HTTP response, the error names the URL and
the network cause, for example `hermes unreachable at
https://neb-ops-gcp.tailb5dd6c.ts.net/llm/llm/generate: fetch failed (ENOTFOUND)`.
An `acquire` attempt with that detail means the shim host is down or its Tailscale
Funnel is off. Restart the host. Do not change HyperCrawl.

The crawl ladder now logs a failed direct navigation too, as
`[hypercrawl] escalation rung "direct" failed for <url>: <error>`. Before this,
only the later residential and unblocker steps logged anything, so a direct step
that stalled for 30 seconds left nothing in the logs.

It deliberately does **not** retry other `4xx`. A `401` from a bad bearer token
or a `400` from a malformed body will not fix itself; retrying would turn a
clear immediate error into a slow one _and_ delay the failover that should
happen instead.

Backoff is intentionally short (250ms base). This absorbs a blip; it is not
meant to wait out an outage — under `auto`, every millisecond retrying is a
millisecond the fallback is not serving.

Why it exists: the production path resolves a Tailscale Funnel hostname, and
that hostname was observed intermittently returning NXDOMAIN (`curl_exit=6`)
while general DNS was healthy. A single miss previously failed the whole
DOM-agent tier. Tunable per call site via `retries` and `timeoutMs`.

`auto` was previously a silent synonym for `hermes` — it named a resilience the code
did not implement. It now wraps both in `model-failover.ts`, which:

- **latches** after the primary throws once, so a multi-step run does not pay the
  dead backend's timeout on every step (a DNS timeout is ~25s; across `maxSteps`
  that is minutes of pure latency for a backend already known to be down);
- logs the failover to stderr, because a silent fallback means nobody learns the
  primary is gone until the fallback breaks too;
- rethrows the **primary's** error when both are down, since that is the one naming
  the backend the operator actually configured.

The latch is per-model-instance and models are resolved per run, so a recovered
primary is picked up on the next run rather than being written off.

The shim's Claude image leg scopes the CLI's Read tool with a path rule
(`Read(<tmpdir>/**)`) rather than a bare `Read` allow — bare `Read` is not
restricted by cwd, and a screenshot is attacker-influenced input, so an
on-screen injection could otherwise read any host file and leak it in the
reply.

### The chain lives in the shim, not in every client

The remote ladder is built ONCE, inside neb-llm-shim (`deploy/neb-llm-shim/`),
not per consumer. Each shim tries its local Claude CLI on the primary account,
then the same CLI on a backup account, and — when `NEB_LLM_NEXT_URL` is set —
FORWARDS the request verbatim (`imageB64` included) to the next shim in the
chain, returning `via: "next:<downstream leg>"` so a served-by-forward is never
silent. The prompt reaches `claude -p` on stdin, not argv: Linux caps one argv
element at 128 KiB and a long page (or a two-hour meeting transcript, the
meeting-recap service shares this shim) crossed it with `Argument list too
long` on 2026-09-03. See `deploy/neb-llm-shim/README.md`, "Prompt transport". A forwarded request carries
`x-neb-llm-forwarded: 1` and is never forwarded again: one hop max, so a
misconfigured NEXT cannot cycle.

Production chain: the neb-ops-gcp shim (Codex → Claude) forwards to
**src-llm-shim** on `screddy-consult` (`https://os.shawn-reddy.com/llm`, Caddy
`handle_path` fronting a loopback-bound instance of the same shim code,
`systemctl --user` unit `src-llm-shim` under the `hermes` user) — Claude-only,
its Hermes primary deliberately unconfigured so it never touches that box's own
Codex session. One POST to `HERMES_LLM_URL` carries all three remote legs;
verified live with a drill (both local legs killed →
`{"via":"next:claude-fallback"}`).

`NEB_LLM_BACKEND=cursor` is a separate mode on that same URL. The shim runs
`agent -p --mode ask` with `CURSOR_API_KEY` and returns `via=cursor`. A failed
ask stays a 502. HyperCrawl still selects `HYPERCRAWL_LLM_PROVIDER=hermes`.
The live neb-ops-gcp unit stays on Codex until an operator deploys this mode.
Bulk row classification stays off the one-process shim. See
`deploy/neb-llm-shim/README.md`.

`HYPERCRAWL_LLM_PROVIDER=cursor` sends the DOM agent and template generator
through that same ask shape on the machine running HyperCrawl.
`HYPERCRAWL_CURSOR_BIN` is an absolute path to `agent`. The prompt goes in a
file. `CURSOR_API_KEY` goes in the child process. `auto` uses this client when
the shim cannot be reached. Production keeps `HYPERCRAWL_LLM_PROVIDER=hermes`.
Vision stays on its Claude transports. An unrecognized provider value selects
Anthropic.

The DOM agent and template generator keep one fallback of their own, the local
Cursor ask client, for a shim that cannot be reached. Vision keeps the local
Claude CLI for that same gap. `HERMES_LLM_FALLBACK_URL` is no longer read by
the DOM path.

### Fallback of last resort: the local Claude Code CLI, not the Anthropic API

Vision uses this CLI. The DOM agent and template generator use the Cursor ask client described above.

`auto`'s fallback (`model-claude-cli.ts`) spawns `claude -p` as a local
subprocess rather than calling `createAnthropicAgentModel` against the raw
Messages API. This is a deliberate substitution, not a stopgap:

**The two Claude auth shapes are not interchangeable.** A `CLAUDE_CODE_OAUTH_TOKEN`
(`sk-ant-oat01-...`) authenticates the CLI but returns `401` against the raw
Messages API. `hypercrawl-vm` has a working Claude Code login (installed
2026-06-08, finally authenticated headlessly via the long-existing
`CLAUDE_CODE_OAUTH_TOKEN` secret) but no separate `sk-ant-api03-...` API key —
so before this change, `auto`'s fallback was unusable on this exact box despite
Claude being right there and working.

Reuses `buildHermesPrompt`/`parseHermesAction` from `model-hermes.ts` rather than
reimplementing the ReAct-over-text contract — the CLI has no more of a native
tool-use channel than Hermes's HTTP endpoint does. It DOES use Claude's native
`--system-prompt` flag rather than folding system text into `-p`, unlike
Hermes's single-argument constraint: folding produced a real bug during
development, where Claude correctly refused a labelled
`[SYSTEM INSTRUCTIONS]` block inside user content as a prompt injection.

**Portability caveat.** Unlike the API-key path, this only works on a host where
`claude` is already installed and logged in. That is true of `hypercrawl-vm`
today. A future deploy target without that login would need either the same
setup repeated, or reverting `auto`'s fallback to
`createAnthropicAgentModel({ apiKey: env.ANTHROPIC_API_KEY })` for that host —
noted inline in `provider.ts` as the fallback-of-the-fallback.

No internal retry loop in the CLI transport: there is no observed flaky-network
failure mode motivating one (it is a local subprocess, not a call across a
Funnel hostname), and this model is already the last line — `model-failover.ts`
calls it only after the primary has thrown, and rethrows the primary's error if
this also fails rather than swallowing it.

**Why this exists.** `HERMES_LLM_URL` pointed at `neb-brain-hostinger`, decommissioned
2026-08-21, whose tailnet DNS stopped resolving; `ANTHROPIC_API_KEY` was separately
returning `401 API key is invalid` and remains unset today (see the CLI-fallback
section above for why that no longer matters). Because the provider resolved to
exactly one model with no fallback, tier 3 timed out on every call and the ladder
simply continued — `acquire()` returned tier-1 markdown and looked like it was
working. Note that `hypercrawl-vm` has no Tailscale client, so `HERMES_LLM_URL`
must be a publicly reachable endpoint (Tailscale Funnel), not a bare tailnet
address.

### Toolgen and the CLI ride the same ladder

`resolveToolgenClient` (template generation) and the CLI's `agent`/`generate`
commands now resolve their LLM exactly like the MCP server does: under `auto`
with `HERMES_LLM_URL`, the shim chain is the primary (the shim itself cascades
Codex → its Claude → the next shim) and the local Cursor ask client is the
single client-side fallback. `hermes` stays strict; the Anthropic default is
unchanged. `HYPERCRAWL_LLM_PROVIDER=cursor` selects that ask client directly. Before this, `generate` and the CLI `agent` command were hard-wired
to `ANTHROPIC_API_KEY` — dead on the production VM for months — even when the
Hermes path was configured and working.

### The vision rung can run on the Claude CLI too

`HYPERCRAWL_VISION_PROVIDER=claude-cli` backs the Computer-Use loop (acquire
tier 5, and `hypercrawl_agent` with `driver: "vision"`) with the local Claude
Code CLI instead of `client.beta.messages.create` — the last rung that was
still hard-wired to the raw API and therefore to this box's long-invalid
`ANTHROPIC_API_KEY`. Optional `HYPERCRAWL_VISION_CLI_MODEL` overrides the model
(default `claude-sonnet-5`). Default behavior without the env var is the raw
API, unchanged.

The CLI has no computer-use beta, so `vision-transport-claude-cli.ts` speaks
the protocol itself, one step per invocation: it takes the LATEST screenshot
from the transcript, writes it to a fresh temp dir, invokes `claude -p` with
a path-scoped permission rule (`--allowed-tools "Read(<tmpdir>/**)"`) so the
permission engine denies reads outside that dir — a bare `Read` allow is not
scoped by cwd, and screenshots are attacker-influenced content, so an on-screen
injection could otherwise exfiltrate host files through the summary — and
requires exactly one JSON action back — from
the dispatcher's own `ComputerAction` vocabulary — which it returns as a
fabricated `computer` tool_use block. One retry on a malformed reply with the
rejection quoted back, then a loud transport error (which beats spinning to
`maxSteps` on garbage).

Two caveats, both by construction:

- **`maxUsd` never trips under the CLI transport** — the CLI is flat-rate and
  reports zero token usage, so `maxSteps` is the effective guard.
- **A CLI spawn per vision step** (measured ~10s each on the DOM tier's
  sibling adapter): fine as the ladder's last resort, wrong for anything
  chatty. The raw-API path remains the default for a reason.

The agent package also exports `createClaudeCliSomTransport` for the Set-of-Mark
rung. It accepts the original `{act}` / `{finish}` replies and the Hermes
`{tool, mark}` / `{tool, data}` envelope, then returns the tool block the rung
expects. It retries an invalid reply once, cleans up the screenshot on success
or failure, and uses the same scoped Read permission and timeout as computer use.
CLI token usage is unavailable, so callers must retain their step limit. Server
provider selection for this transport is tracked in the next repair of #184.

The original shim APIs, `createShimComputerUseTransport` and
`createShimSomTransport`, accept a URL, bearer token, model, timeout and injectable
fetch. They use the Hermes HTTP path for image forwarding and upstream error
details. Shim SoM accepts the original act/finish envelope and reprompts once;
`createHermesSomTransport` retains its single-call malformed-reply fallthrough.

`createFailoverComputerUseTransport` and `createFailoverSomTransport` switch
later calls to fallback after the first primary failure. If both legs fail on
that first call, they report the primary error. Later calls report fallback
errors. A failing diagnostic callback does not prevent the fallback attempt.
The latch belongs to one transport instance; constructing another starts with
the primary again. These package APIs do not change server provider selection.

### The vision rungs inherit the DOM tier's provider

`HYPERCRAWL_VISION_PROVIDER=hermes` backs BOTH deep rungs — the Computer-Use
vision loop (tier 5) and the Set-of-Mark rung (tier 4) — with the neb-llm shim,
the same backend `HYPERCRAWL_LLM_PROVIDER=hermes` already gives the DOM agent.
`HERMES_LLM_URL`, `HERMES_LLM_TOKEN` and `HERMES_LLM_MODEL` are shared with that
tier; nothing else is needed.

**Vision provider selection applies to both acquisition rungs and direct
`hypercrawl_agent` calls.** An explicit `HYPERCRAWL_VISION_PROVIDER` pin takes
precedence over the DOM provider:

| Vision pin | Acquisition vision and SoM | Direct vision loop |
| --- | --- | --- |
| `anthropic` | Anthropic API | Computer Use |
| `claude-cli` | Local Claude CLI | Computer Use with CLI transport |
| `hermes` | Hermes HTTP transports | Native Hermes vision loop |
| `shim` | Hermes shim, then local CLI after first failure | Computer Use with the same fallback |

An unset pin inherits DOM `hermes` or `auto` when `HERMES_LLM_URL` is set.
Otherwise the server uses Anthropic. Explicit `hermes` and `shim` also require
that URL; without it they use Anthropic. Unknown explicit pins use Anthropic.
`HERMES_LLM_TOKEN` and `HERMES_LLM_MODEL` apply to remote transports;
`HYPERCRAWL_VISION_CLI_MODEL` applies to local CLI calls. Each request snapshots
this selection before asynchronous work. A shim failure keeps later calls in
that rung's transport on the CLI for the rest of its loop. A new run starts
with the shim. CLI transports report zero token usage, so `maxSteps` limits
those loops; acquisition still forwards its remaining dollar budget.

The shim already accepts the screenshot: `POST /llm/generate` takes an
`imageB64` field, writes the PNG to a server-side temp dir, and invokes the
Claude CLI with `cwd` set there and `--allowed-tools "Read(<dir>/**)"` — the
same path scoping the local-CLI transport uses, applied on the shim's side.

The screenshot→action protocol itself moved to
`vision-transport-protocol.ts`, shared by the local-CLI and Hermes transports,
so a third backend is a `generate` function and nothing else. The SoM rung
speaks a different Anthropic shape (regular `messages.create` with forced
`tool_choice`), so it gets its own small transport that asks for one JSON
object and fabricates the `tool_use` block `parseSomReply` already reads —
including that function's refusal to invent a `finish` from narration.

The SoM rung draws numbered marks on the page before its screenshot. The page
adapter used to drop the mark data, so on any page with a clickable element the
draw threw and `acquire` moved on to the vision rung without asking the SoM
model. `toSomPage` now passes it through.

Grok often writes a sentence before its JSON. The SoM and vision parsers used to
discard that reply, so the right mark was never clicked. Both now read the JSON
object inside the sentence when there is exactly one usable object. Two usable
objects still count as an unusable reply.

Two caveats carry over from the CLI transport, plus one of its own:

- **`maxUsd` never trips** — the shim is flat-rate and reports no token usage.
- **No retry on the HTTP call**, unlike the DOM tier's Hermes model. Every
  attempt re-uploads a full-page PNG and holds one of the shim's two
  concurrency slots for the length of a vision call, so a silent retry turns
  one slow rung into two and can starve the request that would have succeeded.
  The protocol's one reprompt on a malformed _reply_ still applies.

## Search at volume: proxy rotation

Search engines rate-limit by **exit IP**, not by query. From one address a run dies after
roughly fifteen queries, and it dies _quietly_: the interstitial Brave serves is ~73KB of
app shell, so the generic "tiny contentless stub" block heuristic never fires, the page
parses cleanly to zero organic results, and `hypercrawl_search` used to report
`{results: [], count: 0}` — a rate-limited run looking exactly like an exhaustive one.

`hypercrawl_search` now separates the two. A challenge page is only called blocked when a
challenge marker appears **and** nothing parsed (a results page may legitimately mention
"captcha"), so a genuine zero-hit query is never retried. A blocked SERP is retried from
the next exit in the rotation pool, and a run that stays blocked returns
`{blocked: true, attempts, error}` instead of a bare empty list.

The MCP `hypercrawl_search` tool now walks the same engine ladder as REST search
(`serpProviderOrder` in `packages/core/src/serp.ts`). With `HYPERCRAWL_SEARXNG_URL` set its
default engine is `searxng`: on 2026-10-10 DuckDuckGo and Brave were challenged on every exit of
hypercrawl-vm's 4-exit pool, while SearXNG answered in 1.3 s and Bing in 2.3 s. An explicit
`provider` is tried first, and a challenged, off-topic, or dead engine falls back to the next one.
The reply names the answering engine in `provider` and every engine tried in `providerAttempts`.
Search operators are enforced on the results, not trusted to the engine. `site:` accepts a path
(`site:linkedin.com/in` keeps only `linkedin.com/in/...` URLs; before 2026-10-13 a path made the
whole operator ignored, which let Bing's Jeff Bezos pages answer a Hidden Level CEO query). Each
quoted phrase (`"Jeff Cole"`) must appear unbroken in a result's title, snippet or URL, so a
shared first name no longer satisfies a person search. Quotes match exactly: `"Jeff Cole"` does
not match a page that only says "Jeffrey Cole".
Only the first engine is retried across exits. Each attempt is bounded by
`HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS` and the search by `HYPERCRAWL_SEARCH_BUDGET_MS`. The blocked
error states the real pool state ("3 of the pool's 4 exits were challenged") and suggests a pool
only when none is configured.

Configure a pool one of two ways:

```bash
# Explicit list
HYPERCRAWL_PROXIES="http://user:pass@exit-a:80,http://user:pass@exit-b:80"

# Or a session template — residential vendors vary a session id inside the username
# to hand out distinct exits, so one credential becomes N of them.
HYPERCRAWL_PROXY_TEMPLATE="http://user-US-{session}:pass@p.webshare.io:80"
HYPERCRAWL_PROXY_POOL_SIZE=12   # default 10
```

For IPRoyal dedicated ISP proxies, put the supplied URLs in `HYPERCRAWL_PROXIES`
to rotate across the purchased IPs. Use one supplied URL in `HYPERCRAWL_NATIVE_PROXY`
for a stable native-browser exit. Dedicated IP endpoints keep their credentials
unchanged even when `HYPERCRAWL_PROXY_SESSION` is set.

Dedicated ISP exits are usually bare IPs, so HyperCrawl cannot tell from the
address that they are IPRoyal. List them in `HYPERCRAWL_IPROYAL_HOSTS`
(comma-separated hosts or IPs, for example `HYPERCRAWL_IPROYAL_HOSTS=86.109.84.32`).
Listed exits get the same pause and reserve checks as `*.iproyal.com`. While
IPRoyal is paused, ordinary pages then go direct, and Instagram, X, Reddit and
LinkedIn fail with a clear error. Without the setting, a paused or empty ISP exit
looks like an ordinary proxy. On 2026-11-26 that made every page load on Cloud
Run wait out a 30-second browser timeout, longer than NEBOS's 25-second call limit.

For IPRoyal's rotating residential gateway (`geo.iproyal.com`), session pinning adds
`_session-<id>` to the **password**, preserving country and lifetime parameters.
An eight-character alphanumeric session ID passes through; other names map to a
stable eight-character hash. The default lifetime is 10 minutes unless the password
already specifies one. Existing explicit sessions remain unchanged. See
[IPRoyal rotation settings](https://docs.iproyal.com/proxies/residential/proxy/rotation).

When all configured pool members trip their circuit breakers, the fetch fails with
`No healthy proxy available` until an exit's cooldown expires. It does not open a
browser context using the server's direct IP. Search returns its structured
`blocked: true` response with the cooldown error and attempt count. With no proxy
configured, direct requests remain available.

Drivable browsers report main-document proxy tunnel failures to the pool. New
browsers can avoid an exit whose breaker has tripped; an active login keeps its
selected exit. MCP browser open and URL navigation retry a tunnel failure once
in the same browser. Clicks and submissions are not replayed. Target HTTP blocks,
authentication checkpoints, and configured direct routes do not count as tunnel
failures. A repeated tunnel error still reaches the caller.

When the default egress is IPRoyal and `hypercrawl_browser_open`'s first
navigation fails on a proxy error (a refused tunnel, a `407`, or a goto timeout),
the session reopens without a proxy and the result carries `egress: "direct"` and
a `note` naming the failure. This matches the fetch path. An explicit `proxy`
argument and Instagram, X, Reddit and LinkedIn never fall back. `/v1/health`
probes IPRoyal with the same `HYPERCRAWL_PROXY_SESSION`-pinned credentials the
browser sends, so a password suffix the gateway rejects shows up as a `407`
there instead of only in browser timeouts.

For an IPRoyal failure, inspect the CONNECT response through the actual caller's
route before changing credentials. A `407` with an authentication challenge
indicates proxy authentication; an upstream CONNECT `403` indicates a refused
tunnel. Chromium can report both as a tunnel error. Verify recovery with an IP
echo page in the same browser; a working tunnel does not prove the target login.

`{session}` is substituted with 1..N. The template stays vendor-neutral — it covers
Webshare (`user-US-7`), Bright Data (`user-session-7`), and Apify
(`groups-RESIDENTIAL,session-7`) without core knowing any of them. A template _missing_
`{session}` expands to `[]` rather than N identical entries, which would look like a pool
while sharing one IP and burning it as a unit.

Retries cap at the pool size, and stay at 1 when no pool is configured, since same-IP
retries only waste time. Members rotate round-robin through the existing `ProxyPool`
circuit breaker, so an exit that starts failing is dropped and retried after a cooldown.

Measured on `site:instagram.com "<name>"` against a live engine: **0 results direct**
(captcha) vs **10/10 through a 12-exit US residential pool**. Note that residential
vendors commonly block `google.com` at CONNECT (Webshare returns 405), so pair the pool
with `provider: brave` or a self-hosted SearXNG rather than Google.

### Hosts the proxy refuses: the bypass list

Residential vendors keep their own blocklists, and a refused host is **not** a failing
exit — every exit refuses it identically, so rotation cannot help and the circuit breaker
walks the whole pool trying.

Measured against the deployed IPRoyal pool on 2026-09-14, all four exits:

```
> CONNECT www.sbir.gov:443 HTTP/1.1
< HTTP/1.1 403 Forbidden
* CONNECT tunnel failed, response 403
```

Chromium reports that as the opaque `net::ERR_TUNNEL_CONNECTION_FAILED`, which reads like
a network fault and sent a real investigation looking for a broken proxy. Meanwhile the
VM's own egress reached the same hosts perfectly well (`www.sbir.gov` 200,
`api.usaspending.gov` 200) — the proxy was the only thing in the way.

So government hosts are routed **direct**, and are never offered to the proxy at all:

```bash
HYPERCRAWL_PROXY_BYPASS=".gov,.mil"   # the default
HYPERCRAWL_PROXY_BYPASS=""            # disable: proxy everything, including .gov
HYPERCRAWL_PROXY_BYPASS=".gov,.mil,.example.internal"
```

Syntax is Chromium's proxy-bypass list: a leading dot is a domain-suffix match, so `.gov`
covers `sbir.gov` and `api.www.sbir.gov` alike. It is attached to the parsed proxy
(`proxy.bypass`, and `--proxy-bypass-list` on the Puppeteer backend), so **every** capture
path inherits it — including the drivable agent page, which opens a browser before it
knows which URL it will visit. A proxy is still resolved and passed, so guards that
require one are unaffected; Chromium simply does not tunnel these hosts.

Two related behaviours follow from the same list:

- The residential retry rung in `escalate.ts` is **skipped** for bypassed hosts. Retrying
  a host the vendor refuses costs ~20-30s and reports a failure against the exit, which
  takes the proxy down for the sites that genuinely need it.
- A refused tunnel **stops the acquire ladder immediately** with
  `blocked: true, reason: "proxy_tunnel_blocked: …"`, but only when no later rung could
  draw a different exit: the host is on the bypass list, or at most one exit is configured
  (a single `HYPERCRAWL_PROXY`, a one-member pool, or an explicit per-call proxy). There,
  climbing only re-collects the same error at rising cost, which is exactly how one
  `sbir.gov` acquire burned a whole slot budget before timing out. With a pool of two or
  more exits the ladder records the error and **keeps climbing**: each rung resolves its
  own proxy and round-robins the pool, so one dead or blacklisted exit is the failure the
  next draw and the circuit breaker route around. `classifyTunnelFailure(url)` in
  `proxy.ts` makes that call.

There is one caveat the bypass cannot fix: `api.www.sbir.gov` currently answers
`{"message":"Forbidden"}` (`x-amzn-errortype: ForbiddenException`) to **every** caller,
including SBIR's own documented examples and a plain residential connection. That is an
upstream SBIR API outage, not an egress problem. `www.sbir.gov` HTML and the USASpending
API both serve normally.

## Concurrency: the browser pool cap

Captures used to call `chromium.launch()` each for themselves, with nothing bounding how
many ran at once. Measured on `hypercrawl-vm` (e2-medium: 2 vCPU, 3.9 GB), each launch
costs **6 OS processes and ~460 MB RSS**:

| concurrent captures | processes | browser RSS | free memory after |
|---|---|---|---|
| 4  | 24 | ~1.7 GB | 2.17 GB |
| 10 | 60 | ~4.6 GB | 1.65 GB |

Past roughly a dozen in flight the box is out of memory, and the run fails in a
characteristic order: individual fetches time out, then a fetch of `example.com` dies with
`Connection closed` as Chromium is OOM-killed mid-handshake, then the server stops
answering at all. Nothing leaks — the teardown path was always correct — the machine was
simply asked to run more browsers than it can hold.

Every capture now takes a lease from a bounded pool:

```bash
HYPERCRAWL_BROWSER_MAX_CONCURRENCY=3   # default: CPU count, clamped to [2, 6]
HYPERCRAWL_BROWSER_MAX_USES=20         # retire a browser after N leases
HYPERCRAWL_BROWSER_REUSE=0             # launch per capture, still capped
```
## Collector: LinkedIn list extractor

The Collector extension has an extractor for LinkedIn result lists, used by its
**Scrape this page** button: Sales Navigator lead and account searches, Sales
Navigator lead lists, and LinkedIn people search. It scrolls Sales Navigator's
results pane until no new results load (at most 8 seconds and 100 rows), then
returns one row per person with name, title, company, location, degree and a
canonical profile URL, or one row per account. It runs inside the signed-in
Chrome tab and never reads or sends LinkedIn cookies. The button picks it
automatically on those pages and uses the generic table/card reader everywhere else.
Details are in `packages/extension/README.md`.

## Scrape this page (Collector)

The Collector popup has a **Scrape this page** button. Press it on a page with a
list or table, such as a search result list, and the extension reads the rows
in your signed-in Chrome and saves them on the hosted server as a dataset for
your API key's tenant. The popup answers `Saved N rows as dataset <id>, deleted
<date and time>`, and an agent reads the rows with `hypercrawl_dataset_get`.
**The server deletes every page scrape 72 hours after it is saved.**

The extension reads only what the page shows: table cells by column, or the
largest group of three or more matching cards, with their visible text and
links. Links lose their query string. It never reads cookies, browser storage,
form fields or hidden elements, and never sends HTML. Scraping runs only when
you press the button. It needs a server URL and API key under Settings, and the
server route `POST /v1/datasets`; with no server set the popup shows an error
and saves nothing. See `packages/extension/README.md`.

## Signed-in crawls: push a session to POST /v1/sessions

### Sign in through HyperCrawl's hosted browser

Open `/connect` on the HyperCrawl HTTP host from a phone or desktop. Enter an
existing tenant API key with the `mcp` permission, open the site's HTTPS URL,
and sign in through the displayed browser. Use the field picker for text entry
and tap the image to click. Complete verification challenges yourself, then
choose **Save login and close**. No extension is needed on the user's device:
HyperCrawl captures its own browser's cookies and stores only the chosen domain
in the existing encrypted tenant store. The API key stays in page memory.

Hermes and other MCP clients can also call `hypercrawl_auth_save` with `domain`
and the `sessionId` from `hypercrawl_browser_open`. The caller must own that
tenant's browser session and finish login on that HTTPS domain. The tool returns
domain and cookie count, never cookies. Future browser opens and crawls use the
saved tenant session; verify a real authenticated read because cookie presence
does not prove access. The browser uses the server's configured IPRoyal pool.
Close it when finished; idle sessions expire after five minutes and the login
page closes its browser after twenty minutes.

`POST /v1/sessions` stores cookies for supported sites other than LinkedIn. A LinkedIn save
(`domain: "linkedin.com"`, `li_at` required, optional `userAgent`) never reaches that store:
it goes only into the tenant's persistent LinkedIn server profile, behind the tenant's sticky
residential exit, and is kept only when the server then loads the LinkedIn feed signed in
(otherwise 422 and the added cookies are removed). Chrome and the server then share that
LinkedIn session, and LinkedIn may sign both out. It needs `HYPERCRAWL_LINKEDIN_PROFILE_DIR`;
see [connect LinkedIn](docs/linkedin-current-profile.md). For example:

    {"domain": "example.com", "cookies": [{"name": "session", "value": "...", "domain": ".example.com", "path": "/"}]}

The server encrypts them under the API key's tenant, and every later crawl, acquire or
`hypercrawl_browser_open` of that domain or a subdomain loads them. The cookie fields
follow `chrome.cookies`, so the Collector extension can send what Chrome returns.

`hypercrawl_cookie_sync` has no LinkedIn cookie check, because LinkedIn's login is in the
browser profile, not in cookies. For a LinkedIn domain it says so and points to
`hypercrawl_linkedin_read`, which is the real check: it reads the page and fails with a
sign-in message only when LinkedIn has signed the session out.

The easiest capture is the Collector popup. Open it on the signed-in site and press
**Save <site> login**. The button names the open tab's site. On LinkedIn it reads
**Save LinkedIn login** and sends the login (cookies plus Chrome's user agent) only to the
hosted server's LinkedIn profile, with **Connect LinkedIn** (page reads) as a second button;
after that save, Chrome's `li_at`/`li_a` changes are re-sent at most every 10 minutes. For
other sites, Save adds the site to the local bridge allowlist,
so `hypercrawl auth save <site>` on this machine succeeds without editing the list,
and posts it to `/v1/sessions`. Collector 0.9.1 refuses the save when no server URL and
key are set (that used to look like a successful local save and never reached the cloud).
The server checks the login is signed in before keeping it, and the popup says
"Synced and verified" or the failure reason. Since Collector 0.9.3 a save keeps
running when the popup closes, and the next popup on that site shows how it went. A save that cannot reach
the server, as during a deploy, is tried once more. The server refuses browser requests from unknown
origins ("origin not allowed"), but lets a Chrome extension reach `/v1/*` when it sends an API
key. Set `HYPERCRAWL_EXTENSION_IDS` to accept only the listed extensions. Since
Collector 0.8.2 that post carries Chrome's user agent and the tab's localStorage (read only
after the click, through Chrome's scripting permission, capped at 200 keys and 256 KB), so
the server's site profile starts as this browser.

After **Connect LinkedIn**, the extension also reads a 1st-degree member's connections
list in the open Chrome session. It opens the list in a background tab, waits for it to
load, and keeps the result-card markers the server needs to return `people[]` (reload the
extension after updating it).

From the command line, read the cookies from a local browser profile and send them in
one step, with no extension:

    HYPERCRAWL_API_KEY=hc_... hypercrawl auth save instagram.com --from-browser chrome --remote https://<server>

`--profile <name>` picks a Chrome profile other than `Default`. Without `--from-browser`
it pulls through the Collector bridge as `auth save` normally does. It prints the domain
and cookie count the server saved and refuses an empty capture before sending.

Until this route existed, the Collector could only answer the local WebSocket bridge
on `ws://localhost:9867`. That bridge reaches a browser on the same machine as
HyperCrawl, so on the hosted VM `hypercrawl_auth_save` waited 30 seconds for an
extension that could never connect. It now fails with a message pointing here.

Use a key for the tenant your crawls run under. An SSH MCP process uses its
configured `HYPERCRAWL_TENANT_ID`, falling back to `local` when unset. Match the
key's tenant to that process setting. For the default `local` tenant:

    hypercrawl apikey create --tenant local --user <existing user id> --name collector

The server refuses a push with no cookies, more than 500, or any cookie that belongs
to another site (`.google.com` in an `example.com` push). It answers with counts only
and never returns cookie values. A key with a `permissions` list needs the `sessions`
scope. `GET /v1/sessions` lists domains, accounts and save times; `DELETE /v1/sessions`
with `{"domain": "example.com"}` removes every login saved for that domain.

### Several accounts per site, and logged-out saves

For X, Instagram, Facebook and TikTok the server stores each account's login
separately, keyed by the site's own user id (`twid`, `ds_user_id`, `c_user`,
`uid_tt`; migration 0020). Two teammates saving `x.com` under one tenant keep both
logins, and a resave only replaces that same account's row. Other sites keep one
login per domain.

A save from a browser that has been signed out is refused with a 400, because its
cookies lack the site's login cookie (`auth_token`, `sessionid`, or `c_user` plus `xs`).
Nothing is written, so it can never replace a working login.

Crawls try the newest working login first. "Newest" uses the database clock at
microsecond precision, so two saves within the same millisecond still keep their order.
When a page opened with one login ends on
the site's login page, HyperCrawl marks that login failed and retries the same URL with
the next account. A failed login keeps its cookies and is tried last; the next save for
that account clears the mark. `hypercrawl_auth_list` shows each account with `failedAt`.
Logins saved before this change sit under account `""` until the same account is saved
again, and the server then drops the older copy.

Logins stay inside the tenant whose API key saved them. To share accounts across the
team, save them with keys for the same tenant.

### How often saves and scrapes fail

`hypercrawl_metrics` has an `extension` section for your tenant with two views:

- `requests`: every save or scrape from the extension that reached this server. A request
  refused before sign-in ("origin not allowed", a bad key) counts, and so does one whose
  popup closed before the answer (`closed`).
- `attempts`: what the extension itself reports through `POST /v1/extension/events`,
  including tries that never reached the server.

Each shows the total, error rate, failure reasons and p50/p95 time, overall, per flow and per
extension version. `attempts.failingSites` counts failed saves by site. The numbers hold no
cookies, keys, page addresses or rows. They cover the last `HYPERCRAWL_EVENT_RING` entries and
start over when the server restarts; every request is also logged as a
`[hypercrawl:extension]` line. A failed request whose key is not valid appears only in the log.

`npm run bench:extension` measures the same flows on your machine with the real extension in
Chromium, and CI fails when one breaks (see `bench/README.md`).

## Page scrapes: POST /v1/datasets (kept 72 hours)

`POST /v1/datasets` saves rows that the Collector's **Scrape this page** button read from
the open tab. The server stores them as a dataset of the API key's tenant, and an agent
reads them with `hypercrawl_dataset_get` or the GET routes below:

    {"sourceUrl": "https://example.com/list", "title": "Example list", "kind": "table",
     "rows": [{"name": "Ada Example", "url": "https://example.com/a"}]}

The answer is `{"datasetId": "...", "itemCount": 1, "expiresAt": "..."}`.

**Page scrapes are deleted 72 hours after they are saved.** The window is fixed in code
(`PAGE_SCRAPE_TTL_MS`) and a request cannot change it. Once `expiresAt` passes,
`hypercrawl_dataset_get`, `hypercrawl_run_get` and `hypercrawl_run_list` treat the
dataset and its `page_scrape` run as gone. The run workers then hard-delete expired
rows at startup and every hour, and log how many they removed. Migration
`0021_dataset_expiry.sql` adds `datasets.expires_at`; datasets that runs produce have no
expiry and are untouched.

Rows must be flat records of strings (at most 4,000 characters), numbers, booleans or
null: 1 to 2,000 rows, at most 64 fields each, and the whole body at most 1 MiB.
`sourceUrl` must be http(s) and `kind` names the extractor (`table`, `cards`, ...). Any
other field, such as cookies or HTML, is refused with a 400. A key with a
`permissions` list needs the `datasets` scope. The route needs run storage
(`HYPERCRAWL_RUNS_ENABLED=1` with `DATABASE_URL` and `APP_DATABASE_URL`); without it the
server answers 503.

### Reading a dataset: GET /v1/datasets/:id and /v1/datasets/:id/items

Scripts can read any dataset of their key's tenant over REST, so they do not need MCP.
This covers page scrapes and the datasets that runs produce.

    GET /v1/datasets/<datasetId>
    -> {"datasetId": "...", "name": "Example list", "runId": "...", "itemCount": 3,
        "expiresAt": "2026-10-17T12:00:00.000Z", "createdAt": "2026-10-14T12:00:00.000Z"}

    GET /v1/datasets/<datasetId>/items?limit=100&offset=0
    -> {"datasetId": "...", "itemCount": 3, "items": [{"seq": 1, "data": {"name": "Ada Example"}}]}

`expiresAt` is null for a dataset that never expires. Items come back in `seq` order.
`limit` defaults to 100 and must be 1 to 1,000; `offset` defaults to 0 and must be a
whole number of zero or more. Anything else answers 400. To read everything, add `limit`
to `offset` until a page comes back shorter than `limit`. An unknown id, another tenant's
dataset and an expired page scrape all answer 404, so a key cannot learn whether another
tenant's id exists. Both routes need the same `datasets` scope as the POST, and answer
503 without run storage. `GET /v1/openapi.json` describes both.

## Concurrency: the browser pool cap

Captures used to call `chromium.launch()` each for themselves, with nothing bounding how
many ran at once. Measured on `hypercrawl-vm` (e2-medium: 2 vCPU, 3.9 GB), each launch
costs **6 OS processes and ~460 MB RSS**:

| concurrent captures | processes | browser RSS | free memory after |
|---|---|---|---|
| 4  | 24 | ~1.7 GB | 2.17 GB |
| 10 | 60 | ~4.6 GB | 1.65 GB |

Past roughly a dozen in flight the box is out of memory, and the run fails in a
characteristic order: individual fetches time out, then a fetch of `example.com` dies with
`Connection closed` as Chromium is OOM-killed mid-handshake, then the server stops
answering at all. Nothing leaks — the teardown path was always correct — the machine was
simply asked to run more browsers than it can hold.

Every capture now takes a lease from a bounded pool:

```bash
HYPERCRAWL_BROWSER_MAX_CONCURRENCY=3   # default: CPU count, clamped to [2, 6]
HYPERCRAWL_BROWSER_MAX_USES=20         # retire a browser after N leases
HYPERCRAWL_BROWSER_REUSE=0             # launch per capture, still capped
```

Over the cap, callers **queue** rather than launch, and fail after
`queueTimeoutMs` (60s) with a named error rather than waiting forever — sustained overload
becomes a slow, attributable error instead of an outage. Browsers are reused between
captures and retired after `HYPERCRAWL_BROWSER_MAX_USES`, on any failed capture, or when
one disconnects; each capture still gets its **own context**, so reuse never shares
cookies, storage or proxy state between jobs.

The cap counts leases, not live browsers — gating on the total would deadlock as soon as
the idle set filled it — and a slot is claimed in the same synchronous turn as the
decision to admit, so a burst of simultaneous callers cannot slip past it.

For `hypercrawl_crawl_site` with `intent: "data"`, pages without an aggregate budget are
acquired in bounded waves using the request's `concurrency` value (default 3), while the
response stays in traversal order. Supplying `maxUsd` or `maxSlotSeconds` keeps extraction
sequential so the total budget remains exact.
Two backstops sit behind the cap in the systemd unit, for anything that bypasses it:
`MemoryHigh=2500M` / `MemoryMax=3G` with `OOMPolicy=stop` confine a blow-up to the
service's cgroup instead of taking SearXNG and sshd down with it, and `Restart=always`
(not `on-failure`) brings the service back however it died. Because the observed outage
left the process *running but unanswering* — a state `Restart=` cannot see — a
`hypercrawl-health.timer` probes `GET /healthz` every minute and restarts the service after
two consecutive failures. It probes liveness, not `/health`: `/health` is the readiness report
and answers 503 while egress or SearXNG is down, and restarting cannot fix a dead proxy account,
so a readiness probe would restart the service every minute through an outage. The probe unit loads the same `~/.config/hypercrawl/env` as the
service, so it checks whatever `HYPERCRAWL_HTTP_PORT` the server actually listens on
(9967 when unset); a probe stuck on the default port would restart-loop a healthy server.

## Browser sessions

The Puppeteer capture backend adapts the shared crawl actions to Puppeteer 25 (it reports the Chromium at `PUPPETEER_EXECUTABLE_PATH`, which the VM and the Dockerfile set):
**Generic crawls run on Playwright only.** The `backend` option on the `search` and
`crawl_site` tools accepts only `"playwright"`, so a request for `"puppeteer"` is rejected.
Setting `HYPERCRAWL_BACKEND=puppeteer` now fails the job with an error instead of
switching the browser, so a stale deploy setting cannot route crawls onto Puppeteer.
Puppeteer still runs in three internal places until they are migrated: the X, Instagram
and Facebook capture path (their stealth requirement), authenticated account sessions,
and the vision, agent and learn modes.

The Puppeteer capture backend adapts the shared crawl actions to Puppeteer 24:
`waitForTimeout` uses a host timer, `fill` replaces input or textarea contents,
and `networkidle` maps to Puppeteer's `networkidle0`. This keeps challenge polling
and paginated captures from failing on missing Playwright methods. The real
browser regression in `packages/core/src/backend/puppeteer.smoke.test.ts` covers
navigation, replacement and clearing, waiting, clicking, and content capture.

On the GCP VM, install the memory safety drop-in as `zz-memory-safety.conf` so
it takes precedence over the legacy `hardening.conf`. Confirm the effective
1800 MiB high watermark and 2300 MiB ceiling with `systemctl show`, as described
in [the operator runbook](deploy/gcp/README.md). Checking the file contents alone
can miss a later drop-in that restores the old 3 GiB ceiling.

The GCP SSH stdio bridge admits two client engines at a time and one browser
session per client. Its file leases survive the Node exec and release on exit.
An idle client exits after five minutes; EOF gives browser cleanup five seconds.
This bounds clients outside the main service's memory cgroup. A full bridge
returns a capacity error; the hosted HTTP MCP remains available for shared use.
Verify the admission guard with `python3 -m unittest discover -s tests -p 'test_stdio_admission.py'`.

Beyond one-shot acquisition, HyperCrawl exposes a **stateful browser surface**: 16
`hypercrawl_browser_*` MCP tools that drive a single live page across many calls, so an
agent can read a page, click into it, fill a form, and submit — each step landing on the
same tab. `hypercrawl_browser_open` returns a `sessionId` every other tool takes.

When `hypercrawl serve` has a saved authenticated session for the URL's domain,
`hypercrawl_browser_open` loads that session's cookies and storage into its new
browser context before the first navigation. The lookup uses the request tenant and
the same DB-first, Secret Manager fallback as rendered fetches. Pass the destination
URL to `browser_open` to seed it; opening a blank browser without `authDomain` or inline `storageState` does not
select a saved session. Browser session IDs are scoped to their tenant, including list and close.
During a login or challenge redirect, the browser waits briefly for the new
document before reading page content, so that redirect does not fail the open.
Saved cookies can establish a login, but a site may still block the new browser or
network exit. Check the page returned by `hypercrawl_browser_read_page` before
treating the session as authenticated.

Browser navigation and new-tab tools skip the challenge-settling delay after a
successful JSON or plaintext response. The driver uses the final response status
and content type, so small IP-echo or API documents do not spend the 20-second
HTML challenge budget. HTML responses, HTTP errors, and responses without that
metadata retain the existing challenge checks. This applies to Playwright and
Puppeteer; it does not change navigation retries or proxy routing.

**`hypercrawl_browser_upload` attaches local files to a file input, and it is off by
default.** Point `selector` at the `<input type="file">` itself, never at the button
styled over it: the picker a button opens is a native OS dialog no automation can reach,
while a hidden input is still settable. It is the one browser action that reads the
host's filesystem and sends what it finds to whichever site the session is on, so an
unguarded version would be an arbitrary-file-read primitive with delivery included — an
agent could attach `~/.ssh/id_ed25519` to a form on a site it chose. Paths must therefore
be absolute and resolve inside `HYPERCRAWL_UPLOAD_ROOT`:

```
HYPERCRAWL_UPLOAD_ROOT=/var/lib/reddy2help-linkedin/uploads
```

Leaving it unset disables uploading, which is why shipping this arms nothing on an
existing deployment. Both the root and each path go through `realpath` before they are
compared, so a symlink inside the root pointing outside it is refused on where it lands;
the comparison is on path segments, so `/srv/uploads-secrets` does not pass for root
`/srv/uploads`. A rejected path returns the same message whether or not it exists, so the
guard cannot be used to probe the host's layout.

For an unattended single-operator host, HyperCrawl can own the Chromium process and
profile:

```bash
HYPERCRAWL_BROWSER_PROFILE_DIR=/var/lib/hypercrawl/profile
HYPERCRAWL_BROWSER_CDP_HOST=127.0.0.1
HYPERCRAWL_BROWSER_CDP_PORT=9224
HYPERCRAWL_BROWSER_HEADLESS=0
HYPERCRAWL_BROWSER_PROXY='http://user:password@proxy.example:8000'
HYPERCRAWL_BROWSER_PROXY_SESSION=account-name
npx tsx packages/cli/src/index.ts browser serve
```

Keep the proxy value in a mode-600 service environment file. The named proxy session
pins password entry, verification, and later requests to one exit. HyperCrawl rejects a
proxy without that stable session. The session can sit in the proxy username
(`user,session-<id>`) or in the password suffix that IPRoyal uses
(`password_country-us_state-california_session-<id>_lifetime-7d`, where `<id>` is 8
letters or digits). A password-suffix session is used exactly as written. It also rejects an external CDP URL in the browser
daemon's environment, so owned-profile and operator-owned attach modes cannot overlap.
The daemon keeps one blank page open, closes only on `SIGTERM` or `SIGINT`, and flushes
the persistent profile before exit. Check the loopback endpoint with
`curl http://127.0.0.1:9224/json/version`.

Bootstrap a LinkedIn company-admin login against that running profile with credentials
on process input:

```bash
HYPERCRAWL_BROWSER_CDP=http://127.0.0.1:9224 \
  npx tsx packages/cli/src/index.ts linkedin login \
  --organization 141324024 --company Reddy2help
```

The command reads newline-delimited username and password values from stdin only. It
reads one more line when LinkedIn displays its ordinary verification-code form. It does
not accept those values as flags or environment variables, and it never includes them in
logs or returned data. An existing authenticated profile consumes no input. CAPTCHA,
identity-document, password-reset, repeated-code, unfamiliar checkpoint, wrong-company,
and member-composer states stop with an operator instruction. Success requires the exact
company-admin URL, company title and actor, editor, and Post control. The command never
types post content or clicks Post.

Sessions are a bounded resource: each pins a real Chromium context, so the server caps
concurrency (`HYPERCRAWL_MAX_SESSIONS`, default 4) and sweeps sessions idle past five
minutes. Close yours when done. An unknown `sessionId` is a loud error, never a silently
fresh page.

Puppeteer agent tabs inherit proxy authentication, user-agent, viewport, headers,
and the eval shim before navigation. Child tabs share the context's current cookies
and origin localStorage. Only the initial tab loads the original saved session.
If tab setup fails, HyperCrawl closes that tab and returns the error. Puppeteer
also passes the configured proxy bypass list to Chromium, matching the
Playwright backend's direct-route configuration.

For HTTP MCP callers, the server binds the verified tenant when it accepts each request
and shares one bounded browser-session store across request servers. That lets
`browser_open`, `browser_list`, and later calls use the same tenant's session after
the first HTTP response ends.

### Script in the page, off by default

`hypercrawl_browser_evaluate` runs JavaScript in the live session and returns its JSON
result. It exists because the fixed primitives cannot express everything: reading a field
`read_page` does not serialise, or applying a formatting command to one block of a
rich-text editor rather than the whole body.

It is registered only when `HYPERCRAWL_EVALUATE=1`. The production GCP service sets
that flag with Shawn's authorization. Other installations remain opt-in: script
in an authenticated session reads anything the page can read and acts as the
signed-in user. See `deploy/gcp/README.md` for the existing-VM rollout and live
verification steps.

The capability itself is not new. `select` and `download` are both built on
`page.evaluate`; what was missing was a way for a caller to reach it.

`select` and `download` fell into the expression trap described below. Each passed a
function-shaped string plus a separate argument, so the page returned the function
itself and dropped the argument. `hypercrawl_browser_download` then failed with
`Cannot read properties of undefined (reading 'ok')`, and every `browser_select`
reported a missing element. Both now wrap their script the same way `evaluate` does.
A download returns `{ok: true, detail: "downloaded <name> (<n> bytes)"}` on success,
`download failed: HTTP <status>` when the fetch fails, and `download failed: the page
returned no result` when the page returns nothing.

**`hypercrawl_apply` returns its dry-run screenshot once.** The preview used to carry
the same base64 PNG at the top level and again in `plan.screenshot`, which made a
typical dry-run about 76 KB. The dry-run response now keeps the documented top-level
`screenshot` and omits `plan.screenshot`. A submitted result is unchanged: its
`plan.screenshot` is the only image of the filled form. The REST `POST /apply` route
uses the same compact shape. Verify with
`npm test -- packages/mcp-server/src/apply-result.test.ts packages/agent/src/driver-new-methods.test.ts`.

A string script is evaluated as an **expression**, on Playwright and on Puppeteer alike, so
`(arg) => arg.x + 1` on its own evaluates to the function rather than calling it — and a
function is not serialisable, so the caller used to get `{ok: true}` carrying nothing. A
function-shaped script is now wrapped in a call with `arg` inlined, which makes the
documented parameter behave as the schema says. Plain expressions and IIFEs pass through
untouched.

The pattern that decides "function-shaped" is written to run in linear time. Two earlier
spellings let separate parts of it match the same run of characters: `[^)]*` read an
IIFE's `(()` as an empty parameter list and wrapped it in a second call, and `^\s*` beside
`\(\s*` made `"(" + " ".repeat(n)` backtrack across every split of that run — the
polynomial-regex class CodeQL flags. Leading space is trimmed before the test instead, and
the parameter list is `[^()]*`, which already covers whitespace. A test asserts a 60,000
character pathological script returns in well under a second.

`async` takes `\s*`, not `\s+`. `async(x) => x*2` is valid JS with no space before the
parens, and requiring one sent that spelling down the expression path — returning the
function object and handing the caller `{ok:true, text:"null"}`, the same silent false
success the wrapping exists to prevent. It does not widen the match: `asyncResults` and
`asyncthing.value` have no arrow and are still passed through untouched.

`hypercrawl_browser_open` accepts `authDomain` for a stored host session and
`storageState` for inline Playwright cookies/origins. Inline state takes precedence
and needs no database. Without either input, URL-based session seeding still works.
An explicit host lookup that is unwired, missing or unavailable refuses to open
an anonymous context. The CLI resolves stored sessions under the authenticated
request tenant, and each browser remains owned by that tenant. Failed initial
navigation closes the newly opened context.

The response's `auth` field reports the selected source (`none`, `inline` or
`session:<host>`); it does not confirm that the site accepted the login. Run
`npm test -- packages/mcp-server/src/browser-auth-inputs.test.ts packages/cli/src/auth-load.test.ts`
for MCP transport, precedence, refusal, tenancy and cleanup controls without a
real browser or stored credentials.

Alongside them: `hypercrawl_analyze` / `hypercrawl_quality` (page structure, and whether a
stored template's selectors still resolve against the live page — the signal a redesign
broke it), `hypercrawl_auth_save` / `_auth_list`, and `hypercrawl_metrics` / `_events` /
`_speed` / `_setup` for in-process observability. Tool reference and every env var:
`docs/USAGE.md`.

The registry holds two kinds of template. Selector templates (from `hypercrawl_generate`)
have fields, and `hypercrawl_quality` scores each one. API-replay templates (the
`<domain>_api` tools learned by `hypercrawl_data`) are a saved request with no fields:
`hypercrawl_quality` lists them as `kind: "api-replay"` with their URL pattern, and
`hypercrawl_extract` refuses them with a pointer to `hypercrawl_data`, which replays them.
Before this, both reported an API template as zero fields, which made working templates look
empty.

Saved tools can be inspected and managed one at a time. `hypercrawl_tool_get` shows a tool's
full definition and its template (URL pattern, version, hit count, timestamps); for a saved API
request it redacts cookie, auth, token and key headers and reports the body only as a byte count.
`hypercrawl_tool_rename` renames a tool and refuses a name already used for that domain.
`hypercrawl_tool_delete` removes one tool and keeps the others in its template, deleting the
template row only when it held the last tool. All three take `domain` and `tool`, plus
`url_pattern` when the same name exists in two templates, and return an error when the tool is
missing instead of reporting success. They only see the calling tenant's registry, so another
tenant's tool reads as not found.

Two capabilities are wired only when the server is started via `hypercrawl serve` — the
auth pair and `hypercrawl_setup` — because their implementations live in the CLI package.
Unwired, they say so rather than returning an empty result that would read as "nothing
configured".

### Capturing a session without the Collector extension

`auth save` normally pulls cookies from the Collector extension over the WS bridge. With no
extension loaded it waits 30 seconds and dies, which also rules out any browser the
extension does not load into. `--from-browser` reads the profile's own cookie database
instead, decrypting with the key the browser keeps in the OS keychain:

```bash
hypercrawl auth save instagram.com --from-browser comet
hypercrawl auth save instagram.com --from-browser chrome --profile "Profile 1"
```

Supported: `chrome`, `chromium`, `comet`, `brave`, `edge`, `arc`, `vivaldi`. macOS prompts
for keychain access the first time — click Allow. Everything after the pull is the ordinary
path, so the session is encrypted per-tenant exactly as the bridge route stores it.

**This reads httpOnly cookies, and that is the entire point.** Session cookies are httpOnly:
An importer that skips them copies 30 cookies, reports success, and produces a browser that is
silently signed out — every visible signal says it worked. `readBrowserCookies` therefore
refuses to return a session holding none of the domain's httpOnly cookies when the profile
plainly has some.

A saved session still meets the target's bot detection on use. That is what the stealth and
proxy layers are for; this only gets a real session in.

### Guided login: log in through HyperCrawl and save the session

LinkedIn works differently. Its guided login runs only when the server sets
`HYPERCRAWL_LINKEDIN_PROFILE_DIR` to an absolute path. When it does, the login opens in
the tenant's own persistent browser profile under that directory, behind the tenant's sticky
residential exit. The browser never uses the server's own IP. When `li_at` appears the login
reports `saved` and closes the browser. The session stays in that profile on disk. No cookie
is exported, pooled or returned. LinkedIn then sees the server as one more signed-in device.
It does not see a copied cookie, which it ends within a few requests. Each tenant gets a
hashed directory and a lock, so one tenant cannot open another tenant's profile and two
logins cannot write one profile at once. The exit used is pinned as a hash next to the
profile. Run the login again if the proxy settings change. Without the setting, LinkedIn
still needs the current Chrome Collector connection.

Server browser profiles are being generalized past LinkedIn. `site-profiles.ts` keeps one
persistent profile per tenant, site domain and account under `HYPERCRAWL_PROFILE_DIR`
(default: the LinkedIn directory), each in a hashed 0700 directory with its own lock,
sticky exit and stored user agent. `seed()` puts a saved login (cookies, user agent,
optional localStorage) into a profile, keeps it only when a site check confirms the
sign-in, and otherwise takes back what it added. LinkedIn's server profile runs on it and
keeps its own `HYPERCRAWL_LINKEDIN_PROFILE_DIR` and folder names, so existing sign-ins carry
over.

**Save <site> login** for every other site now seeds a profile too, whenever either profile
directory is set (`site-seed.ts`). `POST /v1/sessions` puts the cookies, the optional
`userAgent` and the optional `localStorage` (up to 4 of the site's own https origins, 200
keys, 256 KB) into the tenant's profile for (domain, account). The account comes from the
site's user cookie (`twid` on X, `ds_user_id` on Instagram, `c_user` on Facebook, `uid_tt`
on TikTok); sites without a rule share one `default` profile. The server then opens
`https://<domain>/` through the profile's sticky exit (`profile:<account>` in the proxy
pool). A sign-in page there, by the site's own rule or a common `/login`-style path, is a
422: the added cookies and keys are taken back, and no sessions row is written. No exit is
a 503, a busy profile 409, and six saves per tenant and site per hour 429. On success the
encrypted sessions row is written as before and marked `profileSeededAt`, and the response
carries `profile: {account, storedIn: "server-site-profile"}`. Without a profile directory,
saves go to the sessions table only, as before.

Signed-in crawls (crawl, acquire and run jobs on `hypercrawl serve`) reuse those profiles
(`profile-crawl.ts`). For each saved login of the host, best first, the crawl opens that
login's profile headless with its sticky exit and stored user agent, and injects no cookies.
A login with no profile yet is converted on its first crawl: the server seeds a profile
from the saved cookies and localStorage with the same site-root check a Save uses, marks
the row `profileSeededAt`, and uses the profile from then on. A login the site rejects is
not converted again by that process and crawls with injected cookies as before. One crawl
uses a profile at a time; others queue for up to 60 s, then fail with "in use" rather than
crawl signed out. A login page reached through a profile marks the profile failed and the
crawl tries the next saved login; when none is left the crawl fails with "the saved
<site> login stopped working on the server; press Save on <site> again in the Collector".
A fresh Save clears the mark. `hypercrawl_browser_open` sessions still inject cookies.

Leftover browser folders clean themselves up too (`browser-temp-cleanup.ts`). A browser that
is killed or crashes leaves its temporary folder behind, and a full disk makes every browser on
the host die with "Target page, context or browser has been closed". Each cleanup pass removes Puppeteer and Playwright temp profile folders nothing has written to for
`HYPERCRAWL_BROWSER_TEMP_MAX_AGE_HOURS` (default 24, or 1 while the disk is below
`HYPERCRAWL_PROFILE_MIN_FREE_BYTES`). It skips any folder a running process names, which covers
idle headless browsers, and anything this user does not own. If it cannot read the process list
it removes nothing. Saved logins are never in these folders. Below the free-space minimum the
run logs LOW DISK and the `profiles` health check goes degraded; a failed sweep degrades it too.
The sweep runs on every `hypercrawl serve`, with or without a profile directory. On Cloud Run,
`/tmp` is held in memory, so leftovers count against the instance's limit; set
`HYPERCRAWL_BROWSER_TEMP_MAX_AGE_HOURS=1` and `HYPERCRAWL_PROFILE_MIN_FREE_BYTES=0` there.
[`deploy/README.md`](deploy/README.md) lists both deployments and how to update the VM.

Profile storage cleans itself up (`profile-cleanup.ts`), at `hypercrawl serve` startup and
hourly, across both profile directories. The budget is the stricter of
`HYPERCRAWL_PROFILE_BUDGET_BYTES` (default 4 GiB) and keeping
`HYPERCRAWL_PROFILE_MIN_FREE_BYTES` (default 2 GiB) free on the disk. Over budget, tier 1
deletes only cache directories inside profiles (`Cache`, `Code Cache`, `GPUCache`,
`Service Worker/CacheStorage`, `ShaderCache`, `GrShaderCache`, `blob_storage`), least
recently used profiles first, so every login survives. Only if that is not enough, tier 2
evicts whole profiles unused for `HYPERCRAWL_PROFILE_IDLE_EVICT_DAYS` (default 30), oldest
first, never one in use (cleanup takes the profile's lock first) and never one saved in the
last 7 days. Each eviction is logged with its tenant, site and account, and that person has
to press Save again. Any one profile whose caches pass `HYPERCRAWL_PROFILE_CACHE_CAP_BYTES`
(default 150 MiB) has them trimmed regardless. A setting that is not a whole number stops
startup. `/health` and `/v1/health` carry a `profiles` check (degraded when cleanup failed
or could not get under budget) and `profileStorage` with total bytes, profile count and
the last cleanup result.

Each saved login row in the sessions table records `profile_seeded_at` (migration
`0022_sessions_profile`) once that exact (tenant, domain, account) login also lives in a
server browser profile. `hypercrawl auth list` and `GET /v1/sessions` report it as
`profileSeededAt`; a row without it is a cookie-only login. A resave keeps the mark.

`hypercrawl_auth_login_start {platform, label}` opens the platform's login page in a visible
browser on the HyperCrawl server and returns a private `liveUrl`. Open the link, then log in
by clicking and typing in the page, including any code or captcha. When the platform sets
its login cookie (`auth_token` on X, `sessionid` on Instagram and
TikTok, `c_user` on Facebook), HyperCrawl saves the session to the account pool as
`healthy` under `(platform, label)` and closes the browser. No Collector extension.
`hypercrawl_auth_login_status {loginId}` reports `waiting`, `saved`, `failed` (with the
reason) or `expired`. Run `hypercrawl_account_verify` afterwards to prove it can read.

Each social account gets one residential exit for life (`account-proxy.ts`): its login,
every retry and all of its reads. With fixed IPRoyal exits (`HYPERCRAWL_PROXIES`) the login
picks one that is not the shared `HYPERCRAWL_NATIVE_PROXY` crawling exit and that no other
account of the same platform holds, so a busy exit's reputation and one account's lock do not
spread. With a rotating template containing `{session}`, the account gets a stable sticky
session id instead. An account already in the pool keeps the exit it was saved with, and the
saved account is pinned to it. With no proxy configured the login is refused rather than sent
from the server's own IP. Each account gets at most three login attempts an hour, because
fast retries are what makes a platform lock an account. The browser is puppeteer-stealth,
like the native providers, and runs on the server's `xvfb-run` display.

The token in `/live/<token>` is the only credential: 32 random bytes, one login, gone when
the login saves, fails or passes its 10-minute limit. At most two logins are open at once.
The view polls a screenshot every 300 ms and forwards clicks and scrolling. Typing goes
through a real text box above the view: click a field in the page, type or paste into the box
and press Send, with Enter, Tab and Backspace buttons and a "hide what I type" switch for
passwords. A text box is required because browsers only fire paste on editable elements,
password managers only fill real inputs, and phones only raise a keyboard for one. Every input
goes through one ordered queue, so characters cannot arrive scrambled on a slow link. Set
`HYPERCRAWL_PUBLIC_URL` (or `HYPERCRAWL_DOMAIN`) so the returned link is absolute. The live
route exists only on the HTTP `serve` process, so the stdio bridge cannot run a guided login.

### Enrolling an account from your own browser onto the server

Some platforms (X above all) refuse logins from an automated server browser, so guided login
cannot always mint a session. Log in normally in your own browser instead, then send that
session to the server's pool from your machine:

```bash
HYPERCRAWL_API_KEY=hc_... hypercrawl account add --platform x --label reader-1 \
  --from-browser comet --remote https://<server>
```

`--from-browser` reads the profile's cookie database (macOS asks once for keychain access) and
`--remote` posts the session to `POST /v1/accounts` instead of the local database. The command
refuses a profile that is not logged in (no `auth_token` on X, `sessionid`
on Instagram and TikTok, `c_user` on Facebook). The server stores `twitter` as `x` and, when no
`--proxy` is given, pins the account to its own residential exit with the same rules as guided
login (`account-proxy.ts`). The key must belong to the tenant whose pool should hold the account.

### Accounts that act for one org (Instagram engagement)

HyperScale runs each customer's own Instagram account through HyperCrawl (design:
hyperscale#497). Those accounts sit in `platform_accounts` beside the pool, with
`external_org_id` set to the HyperScale org (migration
`0016_platform_account_external_org.sql`, which also adds `platform_user_id` and
`platform_username`). They differ from pooled accounts in three ways:

- **The shared pool never selects them.** `AccountStore.listMeta` leaves out every row with
  `external_org_id`, so a crawl or `/v1/platform` read can never borrow a customer's login.
- **Their session is bound to their row.** `OrgAccountStore` encrypts the storageState with
  the row id as AES-GCM additional data (`encryptJson(value, aad)`), so a blob copied onto
  another row fails to decrypt instead of logging that row in as someone else.
- **Every read and write names the tenant and the row id.** Tenant B cannot get or delete
  tenant A's account, and a malformed id answers "not found" rather than a database error.

Tests: `npm test -- packages/registry/src/org-accounts.test.ts` (Postgres via testcontainers;
it skips without Docker, so check the skipped count).

HyperScale manages them over REST, with an `hc_` key that has the `instagram_actions` scope
and an `X-HyperScale-Org: <organizationId>` header on every call:

```
POST   /v1/instagram/accounts      { externalOrgId, externalRef, geo? } -> { accountId, proxyGeo, health }
GET    /v1/instagram/accounts/:id                                     -> { accountId, health, igUserId, username, lastOkAt, cooldownUntil, proxyGeo }
DELETE /v1/instagram/accounts/:id                                     -> { deleted: true }
```

Enrolling labels the row `hs:<org>:<externalRef>`, pins it to its own exit with the same rules
as guided login (`account-proxy.ts`), and returns it `unverified` with no session; enrolling the
same pair again returns the same account. When the sticky exit template contains `{country}`,
`{region}` or `{city}`, they are filled from `geo` and echoed as `proxyGeo`; otherwise
`proxyGeo` is `null`. The geo is stored on the row (`proxy_geo`, migration
`0018_platform_account_proxy_geo.sql`), so `GET` returns it too and Settings can show where
the account appears to log in from. A wrong tenant, a wrong org header and an unknown id all answer 404.
Every `POST` is off unless `HYPERCRAWL_INSTAGRAM_ACTIONS=1` and answers `503 ACTIONS_DISABLED`
otherwise. `/v1/accounts` lists these rows but never counts them as `available`.

For a scoped rollout, set `HYPERCRAWL_INSTAGRAM_ORG_IDS` to a comma-separated list of
exact `X-HyperScale-Org` IDs. This narrows every Instagram account endpoint, including
reads, deletes and receipts, before any account lookup; other organizations receive
`403 ORG_NOT_ENABLED`. An unset variable preserves existing key-scoped behavior.
An explicitly empty, malformed or wildcard value returns `503 ORG_ALLOWLIST_INVALID`.
The list does not replace API-key permissions, tenant/account ownership checks or the
global action switch. Keep the upstream and HyperScale deployment lists aligned.
`HYPERCRAWL_INSTAGRAM_PROXY` optionally supplies a proxy just for Instagram accounts;
its `{session}` placeholder is filled with the stable account identity. It leaves
generic crawl/search egress unchanged and never replaces an existing account's pin.

Tests: `npm test -- packages/mcp-server/src/instagram-accounts.test.ts`.

Logging the account in happens in Instagram's own page, never through HyperCrawl's API:

```
POST /v1/instagram/accounts/:id/login           {}  -> { loginId, loginUrl, expiresAt }
GET  /v1/instagram/accounts/:id/login/:loginId      -> { state, detail, expiresAt }
POST /v1/instagram/accounts/:id/verify          {}  -> { ok, health, igUserId, username }
```

`login` wraps guided login (above) for that one account: the browser opens behind the account's
own sticky exit, HyperScale shows `loginUrl` to the customer, and the customer types the
password into Instagram's page. A request body is refused with 400, so a password cannot even
arrive. The 3-attempts-per-hour limiter still applies and answers `429 LOGIN_LIMITED`. When the
`sessionid` cookie appears, the session is saved into that row (bound to its id) as
`unverified`; login status is visible only to the tenant that started it. `verify` reads a
canonical profile as the account and records the Instagram user id from the `ds_user_id`
cookie. Instagram sets no username cookie, so `verify` also reads the DM inbox's `viewer`
(`readViewer` in `instagram-web.ts`) and stores its username, but only when the viewer's id is
that same `ds_user_id`. Run `verify` once after the login saves and `GET` shows the handle.

Every read or write as one of these accounts goes through `withAccountBrowser`
(`account-browser.ts`), and `verify` is its first user. It differs from the pool captures on
purpose: there is no account choice and no anonymous fallback.

- **One call per account at a time.** It holds a transaction-scoped Postgres advisory lock
  (`OrgAccountStore.withLock`) for the whole browser session, so two server processes cannot
  drive one account. A second caller gets `409 ACCOUNT_BUSY` at once instead of queueing.
- **The account's own exit or nothing.** The browser opens with the row's pinned proxy;
  without one it answers `PROXY_ERROR` rather than borrow the shared crawling exit.
- **Logged in or nothing.** No `sessionid` cookie answers `LOGIN_REQUIRED` before a browser
  opens. Instagram serves its login wall as a 200 page, so a page that shows
  `/accounts/login/` links also answers `LOGIN_REQUIRED` and marks the account `unverified`.
- **Cooldowns hold.** Inside `cooldown_until` it answers `RATE_LIMITED` with `retryAfterSec`.
- **Health is written back** after every use: `healthy`, or `cooling` for 15 minutes when the
  read fails or throws. When Instagram itself pushes back, the outcome decides: a rate limit
  (HTTP 429, or a 400 saying "please wait" or `feedback_required`) cools the account for 24
  hours, and a challenge, checkpoint or lost login marks it `unverified` so the customer logs in
  again. A private or missing target leaves the account healthy. `igProblem` in
  `instagram-web.ts` maps each Instagram answer to the design's codes (`docs/error-codes.md`).
- **The session is written back** after every use. Instagram rotates cookies as a session is
  used, so the browser's whole cookie jar is re-encrypted onto the row
  (`OrgAccountStore.refreshSession`, health untouched). A jar that has lost `sessionid` is
  never saved over a working one, and a failed save is logged without failing the call.

Calls made as the account run inside that page (`igRequest` in `instagram-web.ts`): same
origin, the page's own cookies and CSRF token, and Instagram's web app id, so they leave
through the account's exit looking like Instagram's own web app.

Tests: `npm test -- packages/mcp-server/src/account-browser.test.ts packages/mcp-server/src/instagram-web.test.ts packages/registry/src/org-accounts.test.ts`.

Discovery reads a source account's followers as the org's own account, one page per call
(design H6), so HyperScale can pace pages with its own sleeps:

```
POST /v1/instagram/accounts/:id/followers   { source: { username } | { igUserId }, cursor?, pageSize? (<= 50, default 25) }
  -> { ok: true, source: { igUserId }, candidates: [{ igUserId, username, isPrivate, followsViewer,
       followedByViewer, hasStory }], nextCursor, exhausted, account: { health, cooldownUntil } }
```

It makes the reads EngageMate proved: `web_profile_info` resolves the source,
`/api/v1/friendships/{id}/followers/` returns the page, and `friendships/show_many` gives this
account's relationship to each follower. `hasStory` is true when the follower posted a Story in
the last 24 hours, `null` when Instagram did not say. Fields Instagram leaves out come back
`null`, never a guessed `false`. `nextCursor` is opaque and bound to its source, so a cursor
from one source is refused (400) for another; the next page skips the profile lookup. A private
source this account does not follow is `TARGET_UNAVAILABLE`. A page that claims more results
without a cursor, or hands back the cursor it was given, is `UNREADABLE` rather than an empty
list. It is a `POST`, so the `HYPERCRAWL_INSTAGRAM_ACTIONS` kill switch covers it.

Tests: `npm test -- packages/mcp-server/src/instagram-followers.test.ts` (Instagram is a fake
network behind the real in-page `fetch`).

Before engaging, HyperScale reads a target's live Stories as the account (design H7):

```
POST /v1/instagram/accounts/:id/stories   { target: { igUserId } | { username } }
  -> { ok: true, target: { igUserId, username }, stories: [{ storyId, mediaType, takenAt, seen,
       caption, accessibilityCaption, stickerText }], account }
```

Reading must not mark a Story seen, or the view would happen before HyperScale decided on it.
Instagram's web app marks a Story seen only when its viewer opens it, so this route never opens
the viewer: it makes GET reads only (`feed/reels_media`, after `web_profile_info` for a
username), through a helper that cannot send anything else. `seen` says whether this account has
already seen the Story. `stickerText` joins poll, question, quiz and slider prompts and hashtags,
the text an AI reply can draw on. No reel is `stories: []`; a reel with an item missing its id or
timestamp is `UNREADABLE`, not a shorter list.

Tests: `npm test -- packages/mcp-server/src/instagram-stories.test.ts` (asserts every recorded
request is a GET and none touches a seen endpoint).

For follow-back checks, HyperScale reads the relationship between the account and up to 25
users in one call:

```
POST /v1/instagram/accounts/:id/friendships   { igUserIds: ["123", ...] }   (1-25 numeric ids, duplicates dropped)
  -> { ok: true, statuses: [{ igUserId, followsViewer, followedByViewer }], account: { health, cooldownUntil } }
```

`followsViewer` is Instagram's `followed_by` (the user follows this account) and
`followedByViewer` is `following` (this account follows the user), the same names the follower
harvest uses. It is one `friendships/show_many` call from the logged-in page. If any requested id
comes back without a plain true or false, the whole call is `UNREADABLE` (retryable), never a
guessed `false`, because a wrong "not following back" would unfollow someone. Rate limits cool the
account for a day like the other reads. It is a `POST`, so the kill switch covers it.

Tests: `npm test -- packages/mcp-server/src/instagram-friendship-status.test.ts`.

Before a campaign follow-up, HyperScale asks which of up to 20 people have written back:

```
POST /v1/instagram/accounts/:id/replies   { igUserIds: ["123", ...] }   (1-20 numeric ids, duplicates dropped)
  -> { ok: true, replies: [{ igUserId, lastInboundAt }], account: { health, cooldownUntil } }
```

It is one `direct_v2/inbox/?limit=20` read from the logged-in page, the same call the DM
executor's preflight makes. Only one-to-one threads count, and only messages the other person
sent. An inbox without the expected shape is `UNREADABLE` for the whole call, never an empty
list, because a wrong "no reply" would message someone who already answered. Since 2026-10-27
HyperScale sends its campaign DMs through `actions` here as well, not through Unipile.

Tests: `npm test -- packages/mcp-server/src/instagram-replies.test.ts`.

HyperScale connects the same Instagram account to Unipile for DMs. So Instagram sees one
account on one IP, HyperScale reads the account's pinned exit and hands it to Unipile:

```
POST /v1/instagram/accounts/:id/proxy   {}  -> { protocol: "http" | "https" | "socks5", host, port, username?, password? }
```

The answer carries the exit's password, so the route has its own scope, `instagram_proxy_read`.
A full-access key does not imply it, and neither does the loopback auth bypass: create a key
that names the scope explicitly. Tenant and org checks match the other account routes (404
otherwise), the kill switch covers it because it is a `POST`, and nothing logs the
credentials. An account whose exit has no explicit port or uses another scheme answers
`503 PROXY_ERROR` instead of a guessed exit.

The exit is stored encrypted in `platform_accounts.proxy_url_encrypted`, with the same
AES-256-GCM key as the session (`SESSION_ENC_KEY`). Each blob is bound to its tenant and
account id, so a blob copied to another row or read for another tenant fails to decrypt,
and the app database role cannot select the column. Migration 0019 adds the column.
Before a process first reads an account's exit, it moves any exit still in the old
plaintext `proxy_url` column into the encrypted one and blanks the plaintext, one row at
a time; a second run finds nothing to move. If that move fails (for example
`SESSION_ENC_KEY` is missing), the read fails with an error instead of treating the
account as having no exit, and the next read tries again. To deploy: run
`npm run db:migrate --workspace @hypercrawl/db`, then
`npm run db:rls-bootstrap --workspace @hypercrawl/db`, then restart the service. Nothing
reads `proxy_url` any more except that move. A follow-up migration drops the column once
every environment has run this version.

Tests: `npm test -- packages/mcp-server/src/instagram-accounts.test.ts
packages/mcp-server/src/instagram-proxy-store.test.ts packages/registry/src/account-proxy-secret.test.ts`.

Actions taken as one of these accounts are safe to retry:

```
POST /v1/instagram/accounts/:id/actions   Idempotency-Key: <key>
     { type, target: { igUserId | username }, storyId?, text? } -> { ok, status, code?, retryable?, receipt? }
GET  /v1/instagram/actions/:key                                   -> the stored response
```

The first request with a key reserves it in `instagram_action_receipts` (migration
`0017_instagram_action_receipts.sql`, forced RLS, unique per tenant and key). A repeat key
returns the stored response without touching Instagram, so a retry after a timeout cannot
like twice; the same key with a different body answers `422 IDEMPOTENCY_MISMATCH`. A write that
throws is stored as `UNCERTAIN` and never fired again.

Each action type runs through `executor` (`instagram-executors.ts`), which decides what its
outcome may claim. An action refused before anything reached Instagram (account busy, cooling,
logged out, no exit, or a browser failure before the write was sent) releases its key
(`InstagramReceiptStore.release`, pending rows only) instead of storing the refusal, so a retry
with the same key still runs; busy answers `409 ACCOUNT_BUSY`, the rest 200 with the code. A
failure after the write was sent is `UNCERTAIN`. A write that completed keeps its outcome even if
the page then shows a login wall, and the account is still marked as needing a login.

`HYPERCRAWL_INSTAGRAM_DAILY_CEILING`
(default 1000 per account per UTC day) is a backstop behind HyperScale's own caps and answers
`ACCOUNT_CAP`. `HYPERCRAWL_INSTAGRAM_ACTIONS` unset is the kill switch. An action type with no
executor on this server answers `501 ACTION_NOT_IMPLEMENTED` and stores nothing. Codes:
`docs/error-codes.md`.

`story_view` and `story_like` (`instagram-story-actions.ts`, design H8) follow EngageMate's
proven flow rather than a guessed API. A read-only reel check comes first: a Story that is gone
is `TARGET_UNAVAILABLE` (status `skipped`), and one already seen or liked is `ALREADY_DONE`
(`ok: true`, nothing sent, not metered). Then the account's page opens the Story at
`/stories/<handle>/<storyId>/`, which makes Instagram's own web app fire its Seen mutation,
clicking through the "View story" gate when Instagram shows one. A like then clicks the one
visible Like control and refuses to click when there is not exactly one. A write is confirmed
only by Instagram's receipt for it, matched on the GraphQL root and type EngageMate measured
(`xdt_mark_story_reel_seen` / `XDTMarkSeenResponse`, `xig_send_story_like` /
`XIGSendStoryLikeResponsePayload`) and on this Story's media id. A rate-limit, login or
challenge answer stops the action with that code. No receipt within 20 seconds is `UNCERTAIN`.
`storyId` is required and numeric.

`story_reply` (design H9) opens the Story the same way, then types `text` into the Story's own
reply box (`textarea[placeholder^="Reply to <handle>"]`) and presses its one `Send` button. It
is confirmed only by Instagram's reply receipt
(`direct_story_share_reply_with_slide_message_response`, as EngageMate measured): a message id,
an item id, and a 13-digit `timestamp_ms` inside the attempt, for this Story. The receipt's
`messageId` is returned. `text` is required, at most 200 characters (counted as Unicode code
points) and on one line, since a line break would be typed as Enter; anything else is 400
before a key is stored or a browser opens. A missing reply box sends nothing (`UNREADABLE`).

Tests: `npm test -- packages/mcp-server/src/instagram-story-actions.test.ts packages/mcp-server/src/instagram-story-reply.test.ts`.

`follow` and `unfollow` (`instagram-friendship-actions.ts`, design H10) need `target.username`,
because they open the profile page. The relationship is read first (`web_profile_info`): one that
already holds is `ALREADY_DONE` with nothing sent, a private profile is skipped (a follow there
would only be a request), and a handle whose id no longer matches `target.igUserId` is skipped.
Then the page clicks the profile header's own `Follow` control, or `Following` and then
`Unfollow` in Instagram's confirmation dialog. The write counts only on Instagram's friendship
receipt (`xdt_create_friendship` / `xdt_destroy_friendship`, as EngageMate measured) for that
username and id, with `following` set as expected and no pending request. A follow request, or a
receipt for anyone else, is `UNCERTAIN`. A missing control sends nothing.

Tests: `npm test -- packages/mcp-server/src/instagram-friendship-actions.test.ts`.

`dm` (`instagram-dm.ts`, design H11) moves Instagram DMs onto the account's own session and
exit (design decision 6.1), using EngageMate's proven `direct_v2` transport from inside the page.
It needs `target.igUserId` and one line of `text` up to 1000 characters. First the inbox
(`direct_v2/inbox/?limit=1`) must name this account as its viewer; any other answer sends
nothing and frees the key, and a viewer that is not the account's own user id is
`LOGIN_REQUIRED`. Then `direct_v2/threads/broadcast/text/` is sent once and must answer with an
item id and a thread id. The message counts only when the thread, read back, is one-to-one with
the recipient and holds that exact item from this account with this text; the receipt carries
`itemId` and `threadId`. Anything less after the send is `UNCERTAIN`.

Tests: `npm test -- packages/mcp-server/src/instagram-dm.test.ts`.

Tests: `npm test -- packages/mcp-server/src/instagram-actions.test.ts packages/mcp-server/src/instagram-executors.test.ts packages/registry/src/instagram-receipts.test.ts`.

### Persistent browser profiles

By default every drivable page runs in a fresh throwaway context with cookies injected —
which sites that bind sessions to a device (LinkedIn above all) treat as a stolen cookie
and invalidate server-side. `withDrivablePage` therefore also accepts `userDataDir` (reuse
a persistent Chromium profile on disk, so the same accumulated identity returns every run)
and `executablePath` (drive the Chromium fork that wrote that profile). Seed a fresh
profile once via `storageState` and let it accumulate; never point two concurrent runs at
one profile directory (single-writer), and never copy a profile from another browser (its
cookies are encrypted under that browser's OS keychain). See the doc comments on
`DrivablePageOptions` in `packages/core/src/browser.ts`.

## Which model drives the agent

`HYPERCRAWL_LLM_PROVIDER` picks it: `anthropic` (default), `cursor` for the local
Cursor agent, or `hermes`/`auto` when `HERMES_LLM_URL` is set. Hermes has no native tool-calling, so the multi-turn loop is emulated
with a ReAct-over-text shim (see `model-hermes.ts`).

**Two Hermes HTTP shapes exist, and the wrong one fails silently.** `HERMES_LLM_API=openai`
targets `POST /v1/chat/completions`; anything else keeps Hermes's native `POST /llm/generate`.
R2H OS serves its Hermes through the OpenAI-compatible API *only* — `/llm/generate` there is a
404. The transport used to read the body whatever the status and return `""` when it found no
text, so that 404, a 401 from a stale token, and a genuinely empty completion were the same
event: an empty string, an unparseable action, and a run that stopped with no reason. A non-2xx
now throws with the status and a slice of the body, and a 404 on the native shape says to try
`HERMES_LLM_API=openai`.

**The CLI used to ignore all of this.** `agentCmd` constructed an Anthropic model directly
instead of calling `resolveAgentModel`, so `HYPERCRAWL_LLM_PROVIDER=hermes` was honoured by the
MCP server and silently dropped by `hypercrawl agent` — the CLI went to Anthropic whatever the
config said, and with no key that is an error on the first step. Both paths go through the seam
now, and `--model` overrides the provider's default on either.

`HERMES_LLM_URL` may end in any number of slashes; the agent and toolgen transports both strip
them before appending the path. The strip is a loop, not `replace(/\/+$/, "")`: CodeQL flags that
regex as polynomial-time on a config value, since a long run of slashes that is not at the end
makes it backtrack quadratically.

Toolgen (`hypercrawl generate`) goes through the same seam and the same `HERMES_LLM_API`
switch. `generateCmd` had the identical bypass the agent did — it built an Anthropic client
directly, so a Hermes-configured project was told to set `ANTHROPIC_API_KEY`, advice that was
wrong for its own configuration.

**The vision driver runs on Hermes too.** Anthropic's Computer Use beta is a proprietary tool
protocol — tool type `computer_20250124`, a beta header, and only the Claude models that support
it — so it could not simply be repointed. `vision-loop-hermes.ts` is a second loop instead:
screenshot in, one JSON action out, dispatched through the *same* `VisionDriver` and the same
`openVisionPage` viewport pin the Anthropic loop uses. Only the prompt, the parser and the loop
are new.

`HYPERCRAWL_LLM_PROVIDER=hermes` with `HERMES_LLM_URL` routes `driver: "vision"` to it. Anyone
with an Anthropic key keeps Computer Use, unchanged.

The action vocabulary is seven verbs — click, double_click, type, key, scroll, wait, done —
against Computer Use's dozen. A small model asked for the wider surface picks wrong verbs, and
nothing omitted is needed to fill in a form and submit it. `done` is the only terminator, for the
same reason the DOM shim needs `finish`: without one the loop spins to `max_steps` and returns
nothing.

**Measured before it was written**, against r2h-hermes at 1280x900 on a real page: asked for the
centre of elements named by their visible text, 5 of 6 landed inside the target's bounding box,
median error 6px, stable to ±1–2px across repeats. The one miss was a visually-hidden skip-link at
`x=-9909`, which was not on screen to point at. Asked for a next *action* given a goal, it chose
the right verb and a usable coordinate on all four goals tried, including `done` when told there
was nothing left to do.

**Measured after**, end to end with no Anthropic credential present: given "navigate to the
Contact page", it clicked the nav link, re-screenshotted, recognised it had arrived and stopped —
2 steps, `finalUrl` the contact page. Given "click the Your name field and type Priya Sharma", it
clicked the field, typed, and stopped; reading the DOM back afterwards showed
`{"name":"name","value":"Priya Sharma"}`. That last check matters more than the transcript: a
vision driver that types into nothing looks successful in a transcript and did nothing.

**Quality suite, scored against the live DOM rather than the transcript** (two runs each):

| tier | result |
|---|---|
| simple static pages | 5/6 |
| dense public pages (Wikipedia) | 4/4 |
| Facebook, authenticated | 2/2 |
| LinkedIn, authenticated | 0/4 |

The one simple-tier miss is goal ambiguity rather than a defect: "open any blog article" sometimes
loops instead of picking one. Name the target and it passes.

`actionSettleMs` (default 700ms) is the other half of the same problem: without it the model
photographs the page mid-response and concludes its action did nothing. On LinkedIn that produced
five consecutive clicks on "Start a post", every one on target, because each screenshot was taken
before the composer could animate in — and the repeated clicks then toggled the dialog open and
shut. The loop also tells the model outright when it has repeated an action twice with no visible
change, because a model that cannot tell it is looping will keep looping.

Facebook needs `settleMs: 40000`. Its headless splash runs about thirty-five seconds while the DOM
already holds a feed and a composer, so with the 2s default the model reads the splash, answers
`wait`, and spends its whole budget watching a logo.

The LinkedIn column is not a vision failure, and finding that out took three rounds. First the
cookie jar was corrupt (see `browser-cookies.ts`), which made LinkedIn serve an empty document
that read as bot detection. Then the driver's 30s navigation default timed out on a heavy
authenticated SPA. With both fixed, LinkedIn authenticated once and then began refusing a
well-formed, unexpired `li_at` — first redirecting to `/login/`, then serving its "Welcome back"
re-authentication wall, which names the account and asks for the password again. Re-capturing from
the browser returns a byte-identical cookie, so the invalidation is server-side and a fresh capture
cannot lift it: somebody has to log in again in a real browser first. The model's own reports were accurate throughout:
"page is blank and likely still loading" when the DOM had 3 nodes, and "Start a post is not
available on the LinkedIn login page" when it had been logged out. **Treat LinkedIn as unavailable
to this driver, for reasons above the driver.**

This is not a claim of parity with Computer Use. Those pages are simple and static; a virtualised,
overlay-heavy application UI is a harder visual problem, and the Anthropic loop remains the
stronger driver where a key exists. `usdSpent` is always 0 on the Hermes path, so `maxUsd` cannot
end a run — `maxSteps` and the wall clock are what bound it.

**The wall clock is a hard bound, and `hypercrawl_acquire` passes `maxSlotSeconds` into it.**
The DOM loop races each model call against the time left in `timeoutMs` and stops with
`stoppedReason: "timeout"` when the clock runs out, even mid-call. It used to check the clock
only between steps, so one slow model call could run long past the budget. The acquire ladder's
agent rung sets `timeoutMs` to the slot-seconds still left (capped at 300 s), so
`maxSlotSeconds: 60` stops the agent near 60 s instead of returning 188 s later. A failed rung
attempt now carries the underlying message in `detail` (for example the model's timeout error)
next to the short `reason`, which stays `"error"` or `"timeout"` so flake detection still works.
The SoM and vision rungs do not take a time budget yet; the climb stops before them once the
slot budget is spent.

### Typing into a rich-text editor

`hypercrawl_browser_type` replaces a field's value in one shot by default, which is what
you want for ordinary inputs and for most editors. Pass `clear: false` to send real
keystrokes instead, appending rather than replacing: some editors respond to typing but
ignore a value replacement, and sometimes you mean to add to a field rather than reset it.

The driver has always supported both paths; the MCP schema did not expose the flag, so
keystroke mode was unreachable from an MCP client.

One thing to know when checking your work: `hypercrawl_browser_read_page` renders the page
as markdown, and **not every editable surface appears in it**. LinkedIn's article title is
one that does not, so a field can be set correctly while the markdown shows nothing.
Take a screenshot before concluding that typing failed.

### Saved-session lookup and agent errors

**A saved session serves the host it was captured for and every host under it.**
`getSession` tries the exact host first, then each parent, stopping before a bare TLD, so a
login captured for `linkedin.com` now serves `www.linkedin.com`. It used to match the
domain string exactly: the lookup returned null, the context opened unauthenticated, and
the run ended on an authwall with nothing logged. That reads as an expired login, which
sends you to re-capture the session — the one action that cannot fix it. Exact-first is the
guarantee that matters when both are stored: a session deliberately saved for
`m.facebook.com` still beats the apex one. `sessionDomainCandidates` is pure and unit-tested.

That walk also widens where a credential goes. A session saved for an apex domain is
offered to every host under it, including subdomains that serve other people's content, such
as user pages or support portals on a vendor's domain. Save a session under the most specific
host that needs it when the apex hosts content you do not trust with that login.

**An agent that dies on its first model call now says why.** `AgentResult.error` carries the
message out when `stoppedReason` is `"error"`. The loop used to swallow it, so an expired
`ANTHROPIC_API_KEY`, a blocked endpoint and a malformed request all produced the same
`{stoppedReason: "error", steps: 0}` and were indistinguishable from a bug in the agent
itself.

**A text answer ends a DOM agent run.** When the model ends its turn with text and no tool
calls, the loop treats that text as the final answer. Without a `schema` the run stops with
`stoppedReason: "finished"`, and the text lands in both `data` and `finalText`. With a
`schema` the loop asks once for a `finish` call with matching data; a second text-only reply
stops with `"schema_invalid"` and keeps the text in `finalText`. The loop used to re-prompt
after every text answer, so a model that answered on step 1 repeated itself until
`max_steps` and returned no data. A turn with no tool calls and no answer gets a short user
nudge, so the next request never ends on an assistant turn.

## Testing

`pinnedDeliveryFetch` in `@hypercrawl/registry` accepts the addresses returned by
`resolveSafeWebhookUrl` and connects to those addresses while preserving the
URL hostname and TLS verification. It requires HTTPS, rejects redirects, and
tries alternate vetted addresses under the same caller-supplied abort signal.
Call `response.body?.cancel()` after reading the status to release the body and
agent; bodyless responses and failed requests close their agents before returning.
If cancellation or a request fails along with agent cleanup, the rejected
`AggregateError` preserves both failures. Repeated cancellation shares one result.
The pinned lookup handles both scalar and address-array callbacks used by Node.
Worker integration follows in the run-primitives stack. Run
`npm test -- packages/registry/src/webhook-transport.test.ts` for injected fetch
and agent tests plus a Node socket callback check that blocks connections.

Webhook helpers in `@hypercrawl/registry` sign the exact UTF-8 delivery body with
HMAC-SHA256 and return a bare hexadecimal digest for `X-HyperCrawl-Signature`.
Receivers must verify the raw body before parsing or reformatting JSON. Each
webhook supplies its own secret. After failures, `nextAttemptAt` schedules five
retries at 1 minute, 5 minutes, 25 minutes, 2 hours, and 10 hours. These are waits
from each failed attempt, allowing six total attempts. Exhausted or unusable
attempt numbers return `null`. Store and network delivery integration follows
in the run-primitives stack.
Run `npm test -- packages/registry/src/webhook-delivery.test.ts` for the fixed
HMAC vectors, body-byte sensitivity, retry boundaries, and elapsed-time checks.
Webhook integrations can import `packages/registry/src/webhook-url-guard.ts`.
Call `validateWebhookUrl` before storing a URL to obtain its branded value and
`resolveSafeWebhookUrl` before delivery to obtain the hostname and vetted addresses
for connection pinning. The guard requires HTTPS and rejects any private, loopback,
link-local, site-local (`fec0::/10`), or otherwise blocked DNS answer. It also rejects
empty answers, mismatched address families, lookup errors, and lookups that exceed
the default 10-second deadline. IPv6 checks cover canonical and expanded DNS forms
and apply IPv4 range rules to mapped addresses. Integration follows in the webhook
stack; this module supplies validation without issuing webhook requests.
URLs with username or password userinfo are unsupported; the guard rejects them
before DNS with a fixed diagnostic. Query parameters remain supported.
Validation errors omit the supplied URL, including malformed userinfo and query
values; hostname-resolution errors identify the hostname for diagnosis.
Run `npm test -- packages/registry/src/webhook-url-guard.test.ts` for deterministic
defensive fixtures with injected DNS and no network or database access.

`npm test` runs everything. Two kinds of suite need more than Node:

- **Postgres-backed suites** (registry, sessions, the DB-touching CLI commands) start an
  ephemeral `postgres:16` via testcontainers. They need a reachable Docker daemon — the
  harness probes `DOCKER_HOST` and the usual sockets, Colima included — and
  `describe.skipIf` skips them cleanly where there is none, so a machine without Docker
  gets a green but *smaller* run. Check the skipped count before reading a pass as coverage.
- **Real-browser suites** drive the Playwright Chromium the crawler itself uses.

`@hypercrawl/registry` exports `nextRun(cron, timezone, after)` and `isValidCron(cron)`.
For hashed `H` expressions, both helpers use the expression as a stable parser seed.
Validation and calculation choose the same hashed fields across timezones and boundary
dates, so repeated calculations retain the same local schedule as `after` advances.
The helpers use `cron-parser` with five-field, six-field, and named expression
support. `nextRun` requires an explicit IANA timezone and a valid boundary date;
it returns a new `Date` strictly after that boundary. Empty expressions and invalid
timezone/date inputs produce clear errors. Run
`npm test -- packages/registry/src/cron.test.ts` for UTC boundaries, stepped
schedules, and both DST transitions. These helpers calculate dates without
persisting schedules or executing jobs; scheduler integration follows in the stack.

`packages/cli/src/authed-run.test.ts` is the end-to-end one: it runs `auth save` through
encrypted Postgres, resolves the session through the parent-domain walk, opens a real
Chromium context, and asserts against a local HTTP origin that decides what to serve by
reading the `Cookie` header it actually received. Its unauthenticated control asserts the
sign-in page rather than a thrown error, because a missed session never errors — that
silence is what made the bug expensive.

Three Codex live checks are off by default. Two CLI cases send a missing bearer and a
deliberately invalid bearer to the configured native bridge. Each requires a named
`401 … unauthorized` without an image, and checks the actual Authorization header's
absence or presence before sending. The vision smoke uses a real Puppeteer page and the
production native vision transport, requires an attributed `via: "codex"` response, and
checks the visible heading.
Opt in only with the existing strict configuration (`HYPERCRAWL_LLM_PROVIDER=hermes`,
`HYPERCRAWL_VISION_PROVIDER=hermes`, `HERMES_LLM_API=native`, configured `HERMES_LLM_URL`
and protected `HERMES_LLM_TOKEN`). No endpoint/model or credential replacement is needed:

```bash
HYPERCRAWL_E2E_CODEX=1 npm test -- packages/agent/src/vision-loop.smoke.test.ts packages/cli/src/authed-run.test.ts
```

Opted-in missing configuration, alternate provider credentials, or a missing browser/DB
fixture fail rather than silently selecting a fallback. The vision test permits at most
four actual HTTP sends (including malformed-action repair), each with a 25-second timeout;
each auth control permits one. Safe dispatch/response receipts record counts and header
presence without the URL, token, request body or model text. Native usage is reported as
zero, so `maxUsd` is not a billing ceiling. A live response's `via` identifies the backend; the actual model must be
bound separately to the serving bridge configuration, which may ignore a client model id.

Before running the auth controls, verify the serving bridge has a nonempty configured
bearer and rejects unauthorized requests before parsing or model dispatch. An open bridge
would not be a valid negative control. The former Anthropic invalid-key live case now
tests the configured native route's missing-bearer error instead. The generic
`HYPERCRAWL_E2E_LIVE` and removed `HYPERCRAWL_E2E_ANTHROPIC` flags enable no live checks.

## Dependency security alerts

Dependabot alerts live under the repo's Security tab. To list the open high and critical
ones from a terminal:

```bash
gh api "repos/teamnebula-ai/hypercrawl/dependabot/alerts?state=open&per_page=100" --paginate \
  --jq '.[] | select(.security_advisory.severity=="high" or .security_advisory.severity=="critical")
        | [.dependency.package.name, .security_vulnerability.first_patched_version.identifier] | @tsv'
```

Most alerts are for packages pulled in by other packages. Fix them with
`npm update <package>` when the patched version fits the existing range, so only
`package-lock.json` changes, then run `npm run typecheck` and `npm test`. Use `overrides`
in the root `package.json` only when the parent package pins an older range.

The October 2026 pass moved `proxy-addr` to 2.0.8 (critical), `@modelcontextprotocol/sdk`
to 1.32.1, `@grpc/grpc-js` to 1.14.6, `@fastify/busboy` to 3.2.3 and `source-map-js` to
1.2.2. Two remain open on purpose:

- `basic-ftp` (via puppeteer → proxy-agent → get-uri) is fixed only in 6.x. That major
  version changes FTP behavior, and `get-uri` asks for `^5`, so it waits for an upstream
  `get-uri` release.
- `extract-zip` (via `@puppeteer/browsers`) has no patched release.

## Deploy to GCP

To run the full engine (including authed cookie-pull scraping) on a dedicated GCE VM with Caddy
auto-TLS and a Firebase Auth token gate, use the idempotent provisioning scripts and operator
runbook in [`deploy/gcp/README.md`](deploy/gcp/README.md). Design:
[`docs/superpowers/specs/2026-05-29-hypercrawl-gcp-deploy-design.md`](docs/superpowers/specs/2026-05-29-hypercrawl-gcp-deploy-design.md).

Startup installs Caddy from Debian's own archive. Caddy's Cloudsmith apt repository began
answering `402 Payment Required` on 2026-10-11, and its leftover source list failed the first
`apt-get update`, so the reviewed update path stopped before installing the release. Startup now
deletes that source list and its key before updating; the change is safe to rerun.

### Politeness covers every request the fetch pipeline sends

HyperCrawl paces requests per host. The server builds one `HostThrottle`, and every
request its fetch pipeline sends waits on it: the direct fetch and each escalation
rung (specialist, captcha, residential, unblocker). That covers every tool that
fetches through `deps.fetchHtml` or `deps.fetchPage`: the site crawl with its
robots.txt and sitemap requests, single-page crawl and extract, analyze, the page
fetches inside acquire, search with an HTML engine, and the REST routes. The browser
session tools and the agent drive a page directly and do not wait. The site tools do
not wait again before calling in, so each request takes one slot.
The escalation ladder matters most: it only runs past the direct fetch because a
host just signalled it is unhappy.

**Each host is spaced by the longer of two delays.** One is HyperCrawl's own delay.
The other is the site's robots.txt `Crawl-delay` for the `hypercrawl` user agent, or
for `*` when no group names `hypercrawl`. `RobotsDelayCache`
(`packages/core/src/robots-delay.ts`) fetches `/robots.txt` with a plain HTTP GET once
per origin and reuses the answer for an hour. The GET uses the same exit as a page
fetch (`HYPERCRAWL_PROXY` or the next pool member) and goes direct only when no proxy
is configured. A missing, unreachable, non-2xx, or
malformed robots.txt means no site delay. A `Crawl-delay` above 60 seconds is paced
at 60 seconds, and the server logs that the cap applied. The specialist rung runs,
and takes a slot, only for a domain a platform provider handles.

**The server paces by default.** `buildServerDeps` passes
`DEFAULT_CRAWL_DELAY_MS` (250ms), so a deployment that sets nothing is still
polite. `HYPERCRAWL_CRAWL_DELAY_MS=0` turns off HyperCrawl's own delay. The site's
`Crawl-delay` still applies.

The **library** is unchanged: `crawlThrottleFromEnv` defaults to no delay and no
site lookup, so constructing one by hand never injects surprise latency and the
async executor is unaffected.

`HYPERCRAWL_CRAWL_JITTER_MS` defaults to a **quarter** of HyperCrawl's delay, so
spacing lands in `[delay, 1.25*delay)`: 2000 averages 2250. Set it to `0` for exact
spacing.

Two smaller guarantees:

- The per-host map evicts entries whose slot has passed, swept at most once per
  interval. It previously held every distinct host for the life of the process,
  which leaks in a long-lived server.
- A rung that throws is reported through `onRungError` rather than swallowed. A
  wrong solver key otherwise makes every blocked page try, fail, and fall through
  with nothing to say the rung is dead. The residential retry follows the same
  rule: a proxy timeout or auth failure is paced like any other rung and reported
  before the ladder moves on to the unblocker. When no tier returns HTML, the
  ladder still throws the most recent transport error.

### Crawler policy

[`docs/crawler-policy.md`](docs/crawler-policy.md) states what HyperCrawl does about
pacing, robots.txt, CAPTCHA solving, and fingerprint rotation, and lists the open
questions. It describes the code as it runs, including where robots.txt is not
honored.
### Only macOS and no-keyring Linux are supported, and that is enforced

Chromium's cookie encryption differs per platform, and getting it wrong fails
*quietly*: a key derived with the wrong scheme still decrypts to bytes, and
`httpOnly` is read from the database rather than from the plaintext, so the
existing guard still passes. The result is a captured session that looks valid
and is logged out — the exact failure this command exists to prevent.

So unsupported platforms are refused rather than guessed at:

- **Windows** throws. Chromium there wraps the key with DPAPI and encrypts
  values as AES-256-GCM under a key in `Local State`, which shares nothing with
  the PBKDF2 path used here.
- **Desktop Linux** throws when a session bus and a desktop session are both
  present, because the key then lives in GNOME Keyring or KWallet rather than
  being the constant `peanuts`. Override with `HYPERCRAWL_ASSUME_NO_KEYRING=1`
  if you know the profile was written without one.
- **Headless Linux** — no session bus — is the supported case and uses the
  constant, as Chromium does.

The detection errs toward refusing: a false positive costs a clear error and an
override flag, a false negative costs a silently logged-out session.

Detection reads the process environment, so the test for the headless key clears
`DBUS_SESSION_BUS_ADDRESS` before it runs. `browser-cookies.test.ts` passes on a
GNOME or KDE desktop as well as in a bare container.

The supported runtime is Node 22 or newer. The CLI loads `node:sqlite`
only after a caller selects `--from-browser`; profile capture requires Node
22.5 or newer. After decryption, HyperCrawl rejects non-printable cookie values;
this catches a stale or mismatched key before the encrypted session store can
accept a logged-out session that appears valid.

The temporary copy of the cookie database is made inside a `mkdtemp` directory
created 0700, with the copy itself 0600, and the whole directory is removed in a
`finally`. The previous path was predictable and carried default permissions, so
on a shared machine another local user could read a decryptable copy of the
cookie database for as long as the call ran.

## Staging

Staging runs open work, such as the Instagram stack (#452 to #476), before it reaches `main`.
It shares the production VM (`hypercrawl-vm` in `hypercrawl-neb`) but no production state.

| | Staging | Production |
|---|---|---|
| URL | `https://staging.136.119.211.135.nip.io` | `https://136.119.211.135.nip.io` |
| Branch | `staging` (main plus open stacks, merged normally) | `main` |
| Unit | `hypercrawl-staging.service` ([`deploy/gcp/hypercrawl-staging.service`](deploy/gcp/hypercrawl-staging.service)) | `hypercrawl.service` |
| User and checkout | `hypercrawl-staging`, `/home/hypercrawl-staging/hypercrawl` | `hypercrawl`, `/home/hypercrawl/hypercrawl` |
| Env file | `/etc/hypercrawl-staging/hypercrawl-staging.env` (root, 0600) | `/home/hypercrawl/hypercrawl-residential.env` |
| Ports | HTTP 9968, bridge 9868 | HTTP 9967, bridge 9867 |
| Database | Neon project `hypercrawl-staging` (`royal-field-56385530`, TMN org), database `hypercrawl_staging` | Neon `neondb` |

**API keys.** HyperScale's staging key lives in Secret Manager as
`hyperscale-staging-hypercrawl-api-key` in project `teamnebula-ai`. It carries the scopes
`mcp, crawl, acquire, search, accounts, instagram, instagram_actions, instagram_proxy_read`.
An operator key with full access sits on the VM in `/etc/hypercrawl-staging/operator-api-key`.
Production keys do not work on staging, because staging has its own `api_keys` table.

**Isolation.** Staging has its own Neon project, so it shares no Postgres roles or credentials
with production. Its env file regenerates `SESSION_ENC_KEY`, the REST token and the OAuth
secret. It omits `HYPERCRAWL_GCP_PROJECT`, so staging never loads production's saved sessions
from Secret Manager and accepts only its own database API keys. The unit runs with a private
`/tmp`, cannot read `/home/hypercrawl` or `/etc/hypercrawl`, and caps memory at 900M with no swap
and `OOMScoreAdjust=800`. If the VM runs short, the kernel kills staging first. Staging reuses
production's vendor credentials (proxy exits, CAPTCHA, LLM) and the local SearXNG for reads.

**Instagram kill switch.** `HYPERCRAWL_INSTAGRAM_ACTIONS=0` in the staging env file. Reads answer;
enrolling an account, login, actions and the proxy read return `503 ACTIONS_DISABLED`. Before you
turn it on, give staging its own proxy exits in `HYPERCRAWL_PROXIES`. With the shared fixed exits,
a staging account would pin to an IP that production accounts also use.

**Refresh** after merging more work into `staging`:

```bash
git bundle create /tmp/staging.bundle staging
scp /tmp/staging.bundle hypercrawl-gcp:/tmp/
ssh hypercrawl-gcp 'sudo -u hypercrawl-staging git -C /home/hypercrawl-staging/hypercrawl fetch /tmp/staging.bundle staging \
  && sudo -u hypercrawl-staging git -C /home/hypercrawl-staging/hypercrawl reset --hard FETCH_HEAD \
  && sudo systemd-run --wait --pipe -p User=hypercrawl-staging -p MemoryMax=1G -p Environment=HOME=/home/hypercrawl-staging \
       -p WorkingDirectory=/home/hypercrawl-staging/hypercrawl bash -lc "npm ci && npm run typecheck && npm run build:serve" \
  && sudo systemctl restart hypercrawl-staging.service'
```

The staging user has no GitHub credentials; the bundle carries the code. When the branch adds a
migration, run it with the staging env file before the restart:

```bash
sudo systemd-run --wait --pipe -p User=hypercrawl-staging -p WorkingDirectory=/home/hypercrawl-staging/hypercrawl \
  -p EnvironmentFile=/etc/hypercrawl-staging/hypercrawl-staging.env \
  npm run db:migrate --workspace @hypercrawl/db
```

Check that the env file's `DATABASE_URL` names `ep-quiet-art-b8adw0tz` and `hypercrawl_staging`
first. Then rerun `db:rls-bootstrap` the same way. The Neon owner role also needs
`GRANT hypercrawl_app, hypercrawl_service TO <owner> WITH INHERIT TRUE, SET TRUE`. The bootstrap
does not add that grant, and production's `neondb_owner` has it.

**Stop or remove it.** `sudo systemctl disable --now hypercrawl-staging.service` stops staging.
To take the hostname offline, delete the `staging.136.119.211.135.nip.io` block from
`/etc/caddy/Caddyfile`, run `caddy validate --config /etc/caddy/Caddyfile`, then
`sudo systemctl reload caddy`. Backups sit beside it as `Caddyfile.bak-*-pre-staging`. To remove
everything, also delete the unit, `/etc/hypercrawl-staging`, the `hypercrawl-staging` user and
home, the Neon project and the Secret Manager secret. None of these steps touch production.

## Fingerprint rotation

The stealth layer spoofs the WebDriver flag, plugins, a Chrome runtime, WebGL vendor/renderer,
canvas and audio noise, screen and device props, `navigator.platform`, notification permission, and
WebRTC — the usual headless tells. The values that identify the _device_ (GPU, screen, cores,
memory, platform, languages) come from a **sampled fingerprint profile**, not fixed constants, so
each browser context looks like a different machine.

Why it matters: a constant fingerprint across every context is itself a linkage signal — every
"distinct" session presents an identical device, so a defender can tie them together on the GPU
string alone. `applyStealth` draws a fresh profile from a small pool of realistic, internally
consistent desktop configs (a Win32 box never advertises an Apple GPU) per context. The profiles
live in `packages/core/src/fingerprint.ts`; add to the pool rather than widening any single field on
its own, so every combination stays plausible. Pinning one profile per pooled account (so an
account's device is stable across sessions) is the account-pool follow-up.

### Platform providers (Plan 1, shipped)

`packages/platforms/` replaces the old `core/specialists.ts`, whose `fetch()` returned HTML — which
forced `rung-runners.ts` to set `data: html`, flattening structured records into prose. Providers now
return `records[]` (the product) plus an optional `html` rendering (the markdown path).

| Provider    | Engine                                                                                                                                        | Capabilities                               | Short-circuits the ladder                           |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------------- |
| `linkedin`  | **native (Path B, new 2026-08)** — logged-in AccountPool browser capturing the Voyager API (tree-walk mappers)                                | profile, company, posts                    | **yes** — the authwall defeats _anonymous_ crawling |
| `linkedin` | **Collector** — page reads via `hypercrawl_linkedin_read`, else the tenant's server profile; structured platform API disabled | feed, profile, company, school, network pages | **yes** — requires connected Chrome or a server sign-in |
| `beehiiv`   | **native** — public RSS at `<origin>/feed`                                                                                                    | posts                                      | no                                                  |
| `reddit`    | **native** — public `.json` on any listing; user `about.json` for profiles                                                                    | **profile (new)**, posts, search, comments | no                                                  |
| `luma`      | **native** — public event metadata + authenticated owned guest export + published contact info                                                | events, guests, **contact (new 2026-08)**  | no                                                  |
| `tiktok`    | **native (Path B)** — own browser + residential proxy; TikTok's JS signs `item_list`, we capture it                                           | profile, posts                             | **yes**                                             |
| `instagram` | **native (Path B, new 2026-08)** — embedded profile JSON in the rendered document (primary) + `web_profile_info` XHR interception (secondary) | profile, posts                             | **yes**                                             |
| `x`         | **native (Path B, new 2026-08)** — intercept the timeline (`UserTweets` or, since 2026-10, `UserOriginalsTimeline`) and `UserByScreenName` GraphQL XHRs; mappers tree-walk the nested timeline | profile, posts                             | **yes**                                             |
| `facebook`  | **native (Path B, new 2026-08)** — capture the `/api/graphql/` feed pages (authed, AccountPool); mappers tree-walk story nodes                | profile, posts                             | **yes**                                             |

**Native social (Path B, no-KYC).** Bright Data KYC-gates social platforms, so TikTok, Instagram, and
X are served by HyperCrawl's OWN puppeteer-extra-stealth browser through a commodity **sticky
residential proxy** (`HYPERCRAWL_NATIVE_PROXY`): the platform's own JS establishes the session and
signs its requests, so no signer is reverse-engineered — we capture what the page fetches or embeds.
Two seams carry this: `ctx.browserCapture(url, marker)` returns the JSON body of the first matching
XHR (TikTok `item_list`, IG `web_profile_info`, X `UserTweets`), and `ctx.browserRenderHtml(url)`
returns the fully-rendered document so a provider can parse data EMBEDDED in a
`<script type="application/json">` blob — Instagram's robust primary path, since IG ships the profile

- first page of media inline even when the graphql XHR is IP-gated.

**Instagram web schema, verified live 2026-08-25.** A logged-out profile render no longer ships
`edge_followed_by`, `web_profile_info`, or `window._sharedData`. The current page embeds the user
under `xig_user_by_username`, nested 13 levels deep inside the `require`/`__bbox` bootstrap, with
FLAT counts (`follower_count`, `following_count`, `media_count`) instead of the legacy
`edge_*: {count}` graph. Two consequences are now handled: `findUserObject` walks to depth 24 (the
old cutoff of 12 stopped one level short of the data and silently returned no user), and `mapProfile`
reads the legacy edge first and falls back to the flat field, so both shapes map. Without this the
profile fetch returned null, the provider spent about 48s retrying the dead `web_profile_info` XHR,
and `/v1/instagram/discover` answered 500. Pinned by unit tests that reproduce the real nesting.

**Post count comes from the meta description, not the JSON.** IG sends
`all_media_count: null` in the embedded blob, so a logged-out render exposes the post count only in
`<meta property="og:description">` ("104M Followers, 96 Following, 4,889 Posts"). The provider now
returns the rendered HTML alongside the user object and backfills any count the JSON omitted from
that tag. It fills only what is MISSING: the meta figures are abbreviated ("104M") and so must never
displace the exact values the JSON carries.

**Pagination** rides a third seam, `ctx.browserCaptureAll(url, marker, maxPages)`, which keeps scrolling
and returns every matching XHR body rather than the first. TikTok and X use it to collect several
`item_list` / `UserTweets` pages, map each, dedupe by record id, and honor the caller's limit; a
single-page capture is the fallback. IG pagination is pending live confirmation of its graphql
connection shape (its first page via embedded HTML already works). Live smoke scripts for IG and X
(`scripts/instagram-capture-smoke.ts`, `scripts/x-capture-smoke.ts`) mirror the TikTok one and close
the live-verification gate once run against a residential proxy.

**Authenticated accounts (AccountPool).** Live verification against a residential proxy settled which
platforms need a login: TikTok extracts fine anonymously (16 real posts), but **Instagram and X
login-wall an anonymous browser** — IG redirects to `accounts/login` with no profile JSON on the page,
and X renders the profile shell but never fires the `UserTweets` XHR. So those platforms route through
the **AccountPool** when a database is configured: an account-aware capture layer selects the
least-recently-used healthy pooled account for the URL's platform, opens the stealth browser seeded
with that account's encrypted `storageState` and pinned to its sticky residential exit, runs the
capture, then writes the health transition back (ok → healthy; empty → cooling; challenge → banned).
With no account (or no DB) it falls through to the anonymous capture, so nothing regresses. **Enrolling accounts.** The pool is stocked with `hypercrawl account add --platform <ig|x|facebook|tiktok> --label <name> [--proxy <sticky-residential-url>]` (CLI) or the `hypercrawl_account_save` MCP tool — it captures a logged-in session the same way `auth save` does (the Chrome Collector extension, or `--from-browser <name>` to read a profile's cookie DB) and writes it to `platform_accounts` via `AccountStore.put`, pinned to the account's sticky exit. This is distinct from `auth save`, which stores a session _per domain_ for the generic authenticated crawl; the pool is _per platform_ with labelled, health-tracked accounts. Accounts enroll as `healthy` (a captured live login is the verification, and the pool excludes `unverified` from selection). Inspect the pool with `hypercrawl account list` / `hypercrawl_account_list`, and retire a burned account with `hypercrawl account remove --platform <p> --label <name>` or the `hypercrawl_account_remove` MCP tool. `hypercrawl_auth_delete` removes the stored per-domain session for one domain. Both act only on the calling tenant and return an error, not a silent success, when nothing matched. `hypercrawl account verify --platform <p> --label <name>` (or `hypercrawl_account_verify`) drives the account's saved session to a canonical profile and checks the native engine actually extracts data — marking it `healthy` if the session authenticates, `cooling` if it's expired or login-walled — so a dead login is caught at enrollment rather than on first real traffic. Selection + health policy is pure and unit-tested; the browser glue is smoke-only. TikTok stays on the anonymous path. `scripts/account-capture-smoke.ts <url>`
drives the whole authenticated chain end-to-end against a saved account (needs `DATABASE_URL` +
`SESSION_ENC_KEY`) — the tool that closes the IG/X/FB live-verification gate once an account exists.

**Native providers.** Every platform has its own native engine. The existing Apify adapter and actor
call remain available as a temporary fallback until their removal lands with the follow-up code
changes. For the login-walled
platforms (IG/X/FB/LinkedIn), the native path requires a pooled account: enroll one with `account add`
(see below) and native authenticates. TikTok/Reddit/beehiiv/luma need no account. `parity.ts` (`compareParity`) remains as a
**X timeline rename (October 2026).** A logged-in X profile now loads its posts through the
`UserOriginalsTimeline` GraphQL request instead of `UserTweets`, so a capture that waited only for
`UserTweets` timed out and reported "native capture returned nothing" even with a healthy session.
The X provider now waits for either name (`TIMELINE_QUERY`; capture markers accept `|`-separated
alternatives), and reads the author handle from `user.core.screen_name`, where X moved it, as well as
the old `user.legacy.screen_name`.

**X post records carry the whole post (October 2026).** X cuts `legacy.full_text` near 280
characters and keeps a long post's full text in `note_tweet`. The X mapper used to read only
`full_text`, so long posts arrived cut off mid-sentence. `text` now holds the full post. Each
post record also says what the words depend on: `mediaTypes` (for example `["video"]`), `urls`
(expanded links), `cardTitle` and `cardDescription` (the link preview), `isQuote` with
`quotedText` and `quotedScreenName` (the quoted post, in full), and `isRetweet`. A consumer
that rewrites posts can now skip one that says "watch below" when it has no video to show.

**No Apify — native only.** The strangler is complete: every platform runs on its own native engine and
the Apify bridge has been removed entirely (no `bridge.ts`, no `apifyToken` seam, no actor calls). A
native provider returns its records or `null` — there is no third-party fallback. For the login-walled
platforms (IG/X/FB) that means a pooled account is _required_: enroll one with `account add`
(see below) and native authenticates; without one, those three return nothing rather than falling back to
a paid service. TikTok/Reddit/beehiiv/luma need no account. `parity.ts` (`compareParity`) remains as a
pure, unit-tested way to score one result set against another (e.g. native against a saved golden), but
it no longer gates an Apify cutover — there is nothing left to cut.

The pure mappers (URL classify,
shape normalization, tree-walk) are golden-fixture unit-tested; the live browser capture is smoke-only
(needs a residential IP). IG normalizes both of its observed node shapes (classic `edge_*` and the
newer `xdt` REST-in-graphql); X's mappers walk the tree structurally to survive timeline-shape churn.

The new `contact` capability returns ONLY explicitly published contact data (host/organizer emails,
public partner emails, official registration emails) found on event pages. This is categorically
different from scraping private member lists — it's for consented/public-facing outreach data.

Two entry points: URL-addressed through the `acquire()` ladder, and directly-addressed through the
`hypercrawl_platform` MCP tool — needed because "search Reddit for X" has no URL to match on.

`shortCircuits` is load-bearing. It marks a domain that WALLS normal crawling, which cold-starts the
ladder at rung 6. Setting it on a publicly-fetchable provider makes a single provider miss a hard
failure instead of falling back to the cheaper waterfall. A provider that routes by URL shape also
implements `capabilityForUrl()`, so the registry asks it what a URL means rather than guessing
`capabilities[0]`.

## REST façade + per-request tenancy

Non-MCP callers (NEBOS, Trigger.dev, scripts) can drive HyperCrawl over plain HTTP at `/v1/*`,
served alongside the MCP endpoint by `hypercrawl serve --transport http`:

```
POST /v1/crawl    { url, format? }        -> { url, markdown | html }
POST /v1/acquire  { url, intent? }        -> { data | markdown, via, costUsd, blocked }
POST /v1/platform { platform, capability, url, limit? }
                                          -> { kind, records, engine } | { blocked, reason }
POST /v1/search   { query, provider? }    -> { results }
POST /v1/analyze  { prompt, sources?, format?, maxResults? }
                                          -> { output, failures, source counts }
POST /v1/instagram/discover
                  { referenceUrl }        -> { profile, authenticated, candidates (deprecated) }
GET  /v1/health                           -> per-subsystem readiness; 503 when a critical one is down
GET  /v1/healthz                          -> { ok: true, status: "alive" }
GET  /v1/openapi.json                     -> the OpenAPI 3.1 document
```

`/v1/platform` is the `hypercrawl_platform` tool over REST: it asks one platform reader for one
capability, such as `{platform:"x", capability:"posts", url:"https://x.com/Altimor"}`, using the
same account-aware capture as MCP. Use it when you know what you want from a page. `/v1/acquire`
infers the capability from the URL and climbs a cost ladder, and on 2026-10-12 it returned
`no_rung_satisfied_intent` for an X profile that `/v1/platform` read 20 posts from. A miss comes
back as `{blocked: true, reason}`, never an empty success. It uses the `acquire` key scope.

Local Chromium cookie import accepts SQLite BLOBs returned as `Uint8Array` and
normalizes the selected byte range before plaintext decoding or decryption. It
preserves the cookie value and Chromium domain-hash handling. Run
`npm test -- packages/cli/src/browser-cookies.test.ts` for synthetic encrypted,
plaintext, empty and byte-view controls, including an in-memory SQLite query.

**Per-site exits.** `HYPERCRAWL_NATIVE_PROXY_<HOST>` sends one site's captures through
its own exit. The host has dots turned into underscores and `www.` dropped, so
`HYPERCRAWL_NATIVE_PROXY_X_COM` covers `x.com` and `www.x.com`. Every other site keeps
`HYPERCRAWL_NATIVE_PROXY`. A malformed value fails the capture with an error. X needs a
residential exit. Saved-login site profiles use the same per-site exit, since they pick their exit from the shared pool otherwise: X refused the shared exit in testing, and LinkedIn's connection failed
through the residential exit. Set the per-site variable for X and leave the shared exit for
the other platforms.

**Saving a login into the account pool.** The Collector's Save stores the login for crawls. Tick "Also use this login in the account pool" before Save to also enroll it as a pool account (X, Instagram, Facebook or TikTok). The server pins the account to the site's own residential exit, `HYPERCRAWL_NATIVE_PROXY_<HOST>`, and refuses the enrollment with a 409 if that exit is not set. The login is still saved for crawls when the enrollment is refused, and the proxy password never leaves the server.

**Signed-in reads.** A read through a saved-login profile waits for the page's full load,
not just `DOMContentLoaded`. X draws its signed-in timeline after `DOMContentLoaded`, so earlier
reads returned X's "Something went wrong" error page as content. If that page comes back, the
read now fails with an error that names the site, and the profile is not marked failed.

Native capture resolves proxy configuration from the supplied server environment
in this order: a pinned account exit, a per-site `HYPERCRAWL_NATIVE_PROXY_<HOST>`,
`HYPERCRAWL_NATIVE_PROXY`,
`HYPERCRAWL_PROXY`, then the shared `HYPERCRAWL_PROXIES` list or
`HYPERCRAWL_PROXY_TEMPLATE` pool. Anonymous JSON, multi-page JSON and HTML capture
all accept pool-only configuration and select an exit for each capture. Account
capture and verification use the same resolver. A cooling pool prevents browser
opening. If the supplied configuration loses its proxy after builder creation,
the capture rejects before opening a browser.

Run `npm test -- packages/mcp-server/src/native-proxy-pools.test.ts` to check
pool and template routing, precedence, pinned accounts and teardown with mocked
browser/provider I/O.

`referenceUrl` must name an Instagram profile over HTTP or HTTPS, with a username
of at most 30 characters. The REST handler returns 400 before provider dispatch
for other platforms, reserved Instagram paths, posts, malformed URLs or URL
credentials. The operation adapter enforces the same boundary when called
directly, rejects non-string runtime values before URL coercion, and keeps an
`instagram`-scoped key within Instagram discovery.

Run `npm test -- packages/mcp-server/src/instagram-discovery-scope.test.ts` to
check rejection through a local HTTP listener and the operation adapter, plus
parallel tenant contexts and the profile fields EngageMate consumes.

`/v1/instagram/discover` returns a **shape**, not a page. It exists as its own route rather than an
`acquire` intent because the caller (EngageMate onboarding) scores the result on named fields, and
the generic ladder would hand it a markdown blob. It drives the Instagram provider, which
short-circuits to HyperCrawl's own browser through a residential proxy because Instagram authwalls
the cheap fetch tiers.

Three details worth knowing before consuming it. The profile carries the provider record's stable,
decimal Instagram identity as `id`; username fallbacks and malformed IDs stay out of the response.
The provider normalizes safe integer `id` values (or `pk` when `id` is absent) to strings,
preserves decimal strings without rounding, and rejects unsafe numeric values. Records without
an identity use a `username:` prefix internally, so an all-digit username cannot become an
account ID. The REST adapter also discards any `fields.id` before applying the provider ID.
EngageMate persists that value as `ig_user_id` and refuses to import a profile when it is absent.
The profile also carries **both spellings** of its counts
(`followerCount` and `followersCount`/`followers`, likewise for posts): the provider's mapper emits
the singular form and the known consumer scores on the plural, and a mismatch is neither a type
error nor a runtime error — every account simply scores as having zero followers and is rejected as
`fewer_than_500_followers`.

It fails loudly in three ways it used to fail quietly:

- **`authenticated`** is `false` when the read ran logged out. The capture seams fall back to an
  anonymous browser when no pooled Instagram account is healthy, and that fallback says nothing on
  its own; `traceAccountCaptures` (`account-capture.ts`) reports it. Treat `false` as "public
  data only".
- **A failed read is a 502** with `{ error, code, retryable }`, never a 500 `internal error`. A
  read that threw carries the crawl code (`TIMEOUT`, `CHALLENGE`, ...); a read that returned no
  profile is `PROFILE_UNAVAILABLE`. The raw error is logged, not returned, because it can carry a
  proxy URL with credentials. See `docs/error-codes.md`.
- **`candidates` is deprecated** in the OpenAPI document, along with `searchTerms` and `limit`.
  It is always `[]`: the provider has no Instagram search. Follower harvesting replaces it in the
  Instagram engagement work (design: hyperscale#497).

Tests: `npm test -- packages/mcp-server/src/rest-wiring.test.ts packages/mcp-server/src/rest-facade.test.ts packages/mcp-server/src/account-capture.test.ts`.

The route is scoped as `instagram`, separately from `crawl`, so a key allowed to fetch pages cannot
by itself spend residential-proxy budget.

**Auth is per-request, by API key.** The bearer key resolves to a tenant, and the operation runs
under _that_ tenant — so the same handlers serve many tenants from one process. This closes the old
`TODO P1`: tenant was a process-wide constant; it is now a live per-request value carried in an
`AsyncLocalStorage` and read through `deps.tenantId`. Resolution **fails closed** — an absent or
unknown key on an authed route is `401`, never a fallback tenant. Only the API key's sha256 hash is
stored; the raw key is shown once at creation.

```bash
# mint a key (needs DATABASE_URL — the api_keys table lives in Postgres)
hypercrawl apikey create --tenant acme --user user-acme --name nebos
hypercrawl apikey list   --tenant acme
hypercrawl apikey revoke <id> --tenant acme

# call the façade
curl -sS -H "Authorization: Bearer hc_..." -H "content-type: application/json" \
  -d '{"url":"https://example.com/"}' https://<host>/v1/crawl
```

**`--tenant` and `--user` must already exist.** Both are foreign keys (`api_keys.tenant_id` →
`tenants.id`, `api_keys.user_id` → `users.id`), so minting a key for an id that has no row fails on
the insert. The CLI now names which of the two is missing. Passing a person's name to `--user` when
`users` holds only service ids is the usual way to hit this:

```
$ hypercrawl apikey create --tenant local --user shawn --name smoke
hypercrawl: no user 'shawn' exists, so the api_keys.user_id foreign key rejected the insert.
```

### CLI errors say what failed

`formatCliFailure` redacts thrown values on purpose (CodeQL baseline, #122): an arbitrary error can
carry a DSN or a bearer token, and the CLI must not print one. Redacting every error also swallowed
the messages this repo writes deliberately, so usage text and validation errors reached the operator
as a bare `hypercrawl: Error: command failed`. A foreign-key violation on `apikey create` then read
as a connection fault, and the only other line on screen — node-postgres's `sslmode` deprecation
warning — looked like the cause. It was not; that warning is cosmetic, and the DSN was fine.

The split is by provenance rather than by content:

- **`CliError`** carries a message this codebase authored. It renders verbatim.
- **Everything else** stays redacted, and now points at the switch below instead of dead-ending.
- **`HYPERCRAWL_DEBUG_ERRORS=1`** prints the underlying error and stack, opt-in, for an operator
  debugging on their own machine.

Throw `CliError` for anything an operator is meant to read. Never interpolate a raw error, a
connection string, or a credential into one.

`hypercrawl --help` used to print `hypercrawl: TypeError: command failed` and exit non-zero:
`help` was not a declared option and `node:util`'s `parseArgs` is strict, so any unrecognised
flag threw before a command ran. Parsing now lives in `packages/cli/src/args.ts`, so it is
unit-testable without executing a command, and `--help`, `-h` and a bare `help` print usage.
Its usage errors are `CliError`s (`OperatorError` is the same class under the name the
search-path fix used). An unknown option is reported by NAME only: `hypercrawl --token=sk-live-...`
is a plausible typo, and node's own message quotes the whole token.

### `HYPERCRAWL_REST_TOKEN` is not an API key

It is the shared secret for the legacy plain-HTTP `POST /crawl` shim (the cliqk apply driver's
route), and it is unrelated to `/v1/*`. Presenting it to a `/v1/` route correctly returns
`401 invalid API key`; that is the two credentials being different, not a stale token. `/v1/*` takes
an `hc_…` key from `apikey create`, and `/crawl` takes this bearer.

### Node 22 or newer

`better-sqlite3` carries the registry, and 11.x does not compile against Node 26: V8
removed the deprecated APIs it uses, so `npm rebuild` fails with

```
make: *** [Release/obj.target/better_sqlite3/src/better_sqlite3.o] Error 1
```

13.x builds there. It needs Node 22 or newer, which is what `engines` now says in the
root and in `hypercrawl-mcp`; both understated the real floor before.

CI pins Node 22, so this only ever showed up on a developer machine running something
newer, as a single failing registry test that looked like a code fault and was not one.

### CI

CI is the GitHub Actions workflow `.github/workflows/ci.yml` on the NEBOS runner pool (`vars.CI_RUNNER_LABEL`). On every push and pull request it runs each `ci:*` script in `package.json`; its check on the exact head commit is the merge check, and a commit with no check has not been checked.

| Script | Runs |
|---|---|
| `ci:typecheck` | `tsc -p tsconfig.json` |
| `ci:test` | `sh scripts/ci/test.sh` |
| `ci:docker` | `sh scripts/ci/docker-build.sh` |

The scripts live in `scripts/ci/`. Those that start a container use the `vercel-ci-docker-run` shim the CI
workflow installs, or plain `docker run` without it. Vercel CI, which ran these from 2026-11-23, is retired;
its `vercel.json` and `turbo.json` were removed on 2026-12-07 and the scripts dropped their `vercel-` prefix.

### This repo builds with npm

`package-lock.json` is the lockfile. The Dockerfile copies only `package.json` and
`package-lock.json` and runs `npm ci`, so nothing else is consulted at build time. Running `pnpm`
(or an `npx` that resolves through pnpm) drops a `pnpm-lock.yaml` that is inert but misleading —
it is gitignored for that reason. If you see one locally, delete it rather than committing it.

`.claude/.evidence-reads` is the same shape of problem and is now ignored for the same reason.
An agent writes it each run to note which files it read; it is regenerated every session and
means nothing to anyone else. It reached three separate branches on three separate occasions
and had to be pulled back out of each, because nothing stopped it — a file that is untracked but
not ignored shows up in `git status` on every branch and gets swept into the next `git add -A`.

### The HTTP MCP transport builds a server per request

`serve --transport http` creates one `McpServer` for the process, and the stdio transport connects to
it exactly once, which is correct. The HTTP handler must NOT reuse it: the SDK's `Protocol` permits a
single transport per instance, so connecting a fresh transport to the shared server threw on every
request after the first that a container instance served:

```
-32603 Already connected to a transport. Call close() before connecting to a new
       transport, or use a separate Protocol instance per connection.
```

The first request on a cold instance succeeded, so a single smoke test looked green and the failure
only surfaced once a second caller arrived, when NEBOS became the second consumer. The handler now
builds a server per request, registers cleanup before dispatch, and closes the server with its
transport. A focused regression sends two sequential requests and proves they receive separate
Protocol instances.

**The browser session store is per process, not per request.** A server per request must not bring
its own `hypercrawl_browser_*` session store. `createServer` used to build one on every call, and
each store started a 60-second sweep timer and joined the shutdown set. On the HTTP transport that
meant one more timer and one more retained store per MCP request, so memory and timers grew with
traffic. A session opened in one request was also gone by the next, because the next request had a
new, empty store. `createServer` now uses one store for the whole process, built on first use, unless
the caller injects `browserSessions`. `browser-session-store-lifetime.test.ts` builds five servers
and asserts one store and one sweep timer.

**Acquisition telemetry is per process and per tenant, not per request.** `hypercrawl_metrics`,
`hypercrawl_events` and `hypercrawl_speed` read a ring of recent acquisition records. That ring
used to be created inside `createServer`, so on the HTTP transport each request got an empty one:
`hypercrawl_acquire` wrote its record into a ring that disappeared with the request, and the next
call to `hypercrawl_events` returned `[]`, `hypercrawl_metrics` a total of 0 and
`hypercrawl_speed` a count of 0. The ring now lives for the whole process, one per tenant, so a
tenant only ever sees its own URLs. `HYPERCRAWL_EVENT_RING` still sets how many records each
tenant keeps (default 500). The records stay in memory, so a restart clears them.

`hypercrawl_data` now records its runs as well. It runs only the cheap waterfall, so its rows are
tier 1 with zero cost and zero slot-seconds. A markdown floor counts as unsuccessful, the same rule
`hypercrawl_acquire` applies to a data request. The REST `/v1` acquire route still logs records to
stderr without feeding these tools. Verify with
`npm test -- packages/mcp-server/src/acquire-telemetry.test.ts`, which drives each call through its
own request-scoped server, exactly as the HTTP transport does.

### Calling the MCP surface as a service (`HYPERCRAWL_MCP_TOKEN`)

The MCP endpoint is the catch-all behind `withFirebaseAuth`, and a Firebase ID token is minted from an
interactive email/password sign-in — the wrong shape for a service caller like NebOS. Set
`HYPERCRAWL_MCP_TOKEN` and that value is accepted on `Authorization: Bearer` as a shared service
credential, compared with `timingSafeEqual`, attributed to uid `svc:shared-token`. Firebase remains the
fallback, with the verified UID resolved through `users.active_tenant_id` before tools run. Unset or empty disables the
branch — it can never turn an absent bearer into a valid credential.

**Why a second header is not needed.** On Cloud Run the two gates would otherwise both want
`Authorization`: IAM wants a Google-signed OIDC ID token, the app wants its own. Cloud Run publishes
`X-Serverless-Authorization` for exactly this, and when both are present only that header is checked for
IAM. Verified against the live service — an OIDC token on the side channel with a sentinel string on
`Authorization` returns the app's own JSON-RPC `unauthorized`, proving `Authorization` reaches the
container unmodified:

```
X-Serverless-Authorization: Bearer <OIDC>   ->  satisfies Cloud Run IAM
Authorization:              Bearer <token>  ->  reaches this app untouched
```

Use a secret distinct from `HYPERCRAWL_REST_TOKEN`: that one gates only `POST /crawl` and `POST /apply`
for the apply driver, and sharing one value would make a single credential grant both the legacy shims
and the whole MCP tool surface.

**`/crawl` and `/apply` now fail closed.** They were guarded by `if (restToken)`, so an unset or empty
`HYPERCRAWL_REST_TOKEN` left both routes open to anything that could reach the process — the inverse of
the guard's intent. With no token configured they are now loopback-only, matching how the
`HYPERCRAWL_AUTH_DISABLED` bypass behaves.

`HYPERCRAWL_AUTH_DISABLED=1` skips auth for local dev — and it is **enforced to loopback peers**: a
request from a non-loopback address still requires a key even when the flag is set, so flipping it on a
public bind cannot open the surface. That enforcement lives in `withFirebaseAuth`
(`packages/cli/src/auth-gate.ts`) and is checked per request, not at bind time, so a container that must
listen on `0.0.0.0` (Cloud Run) still starts and still refuses remote callers. A peer whose address
cannot be read counts as remote.

This sentence described the intended behaviour long before anything implemented it. Until then the flag
served **every** caller unguarded, and it is set on the `hypercrawl` Cloud Run service in
`teamnebula-ai` (`ingress: all`), where only a Cloud Run IAM binding limited to HyperScale's runtime
service account stood between the internet and an unauthenticated browser API holding `DATABASE_URL`
and `SESSION_ENC_KEY`. If you deploy with this flag set, the loopback rule is now the backstop — but the
flag still has no business being set outside local dev. Runs/datasets endpoints are additive once the run-primitives work
lands. The MCP HTTP transport also resolves per-user API keys and Firebase user tenant assignments; only the shared service credential and loopback development bypass use the deployment tenant.

The edge is hardened against unauthenticated abuse: request bodies are **capped at 1 MiB and rejected
(413) before the auth check** (so no key is needed to exhaust memory), API keys carry **per-route
permission scopes** (an empty permission list = full access; a scoped key is limited to its listed
routes, `403` otherwise), an authed route with **no key store configured returns `503`** (not a
misleading `401`/`500`), and the `500` path returns a generic message (internals are logged, never
returned). The API-key `last_used` stamp is fire-and-forget, off the hot auth path.

`/v1/analyze` adds tighter limits after authentication. Prompts stop at 4,096 characters, the route
uses at most 64 unique search terms, and prompt scoring reads at most the first 1,000,000 characters
of each safe document. Three source acquisitions run across the process at once. The bounded waiter
queue expires stalled work after ten seconds, and one response retains no more than 5 MB of source
results.

Client disconnects cancel queued search and source work. Browser capture closes a context that
finishes opening after cancellation, and request cancellation does not count against the proxy
circuit breaker.
### Connecting Claude or Cursor/Grok with OAuth

The HTTP MCP server speaks the standard MCP OAuth sign-in, so a claude.ai custom
connector can point straight at `https://<host>/mcp` with no Hermes bridge. It is
off until you set three values (names are in `.env.example`):

| Setting | Value |
|---|---|
| `HYPERCRAWL_OAUTH_ENABLED` | `1` |
| `HYPERCRAWL_PUBLIC_URL` | the public https origin, e.g. `https://136.119.211.135.nip.io` |
| `HYPERCRAWL_OAUTH_SECRET` | 32+ random characters (`openssl rand -hex 32`); signs client registrations |

`DATABASE_URL` must also be set, and the database needs migration
`0015_oauth_tokens.sql`. With OAuth enabled and any of these missing, `serve`
exits at startup and names the missing setting.

To connect from claude.ai: Settings → Connectors → Add custom connector, URL
`https://<host>/mcp`. Claude registers itself, then opens a HyperCrawl consent
page. Paste an existing HyperCrawl API key that carries the `mcp` permission
(a key from `hypercrawl apikey create --tenant <id> --user <id> --name <label>` has no
permission list, which counts as full access).
HyperCrawl uses the key once to find your tenant and user. It never stores,
logs or echoes the key, and the connector then works under that tenant.
Claude Code connects the same way with `claude mcp add --transport http hypercrawl https://<host>/mcp`.

What the server does:

- `GET /.well-known/oauth-protected-resource[/mcp]` and
  `/.well-known/oauth-authorization-server` answer without auth. An
  unauthenticated `/mcp` call gets `401` with
  `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
- `POST /oauth/register` accepts only `https://claude.ai/api/mcp/auth_callback`,
  `https://claude.com/api/mcp/auth_callback`,
  `https://www.cursor.com/agents/mcp/oauth/callback`,
  `https://cursor.com/agents/mcp/oauth/callback` and `http://localhost` /
  `http://127.0.0.1` callbacks on any port. The client id is an HMAC-signed copy of
  those redirect URIs, so registrations survive restarts; rotating
  `HYPERCRAWL_OAUTH_SECRET` forces every client to register again.
- `/oauth/authorize` requires PKCE S256. The consent page sends `no-store`,
  `X-Frame-Options: DENY` and a strict CSP. Each pending sign-in lives in process
  memory for 10 minutes and works once.
  Cursor consent also permits the exact canonical callback and shared Grok MCP
  dashboard return paths in `form-action`, so Chrome can follow the redirects.
- `/oauth/token` issues `hco_` access tokens (1 hour) and rotating `hcr_` refresh
  tokens (30 days). A code works once. Reusing a code or an already-rotated
  refresh token revokes every token from that sign-in. `POST /oauth/revoke`
  revokes the whole sign-in too.
- The `/mcp` gate accepts `hco_` tokens only for this resource and runs the tools
  under the grant's tenant. Expired, revoked or wrong-resource tokens get `401`.
  `hc_` keys, `HYPERCRAWL_MCP_TOKEN` and Firebase tokens behave as before.

Deploying to `hypercrawl-vm` still needs, in this order: run
`npm run db:migrate --workspace @hypercrawl/db` and the RLS bootstrap against the
Neon database, add the three settings to the service env, restart
`hypercrawl.service`, then check
`curl https://136.119.211.135.nip.io/.well-known/oauth-authorization-server`.
Pending sign-ins live in one process, so this assumes a single instance.

### OAuth access tokens on the MCP gate

`OAuthTokenStore` (`packages/registry/src/oauth-tokens.ts`) issues and checks the
grants behind the MCP OAuth connector. A code expires after 5 minutes and works
once, and the store checks PKCE S256, the client and the redirect URI. Access
tokens (`hco_`) last 1 hour. Refresh tokens (`hcr_`) last 30 days and rotate on
every use. Reusing a code or a rotated refresh token revokes every token from
that sign-in. Lookups skip soft-deleted tenants.

`withFirebaseAuth` accepts `hco_` bearers only when the server passes
`resolveOAuthToken`, and then runs the handler under the grant's tenant and user.
When the server also passes `resourceMetadataUrl`, every `401` carries
`WWW-Authenticate: Bearer resource_metadata="..."` so MCP clients can find the
sign-in. Without those options the gate behaves as before: it rejects `hco_`
tokens and sends no new header. The discovery, consent and token endpoints that
turn this on are described above.

## Public-company research

Use `fetchMode: "public-http-first"` with `hypercrawl_crawl_site` or `hypercrawl_map`
for anonymous company research. The crawler fetches raw HTML, robots.txt, and sitemaps
before using the existing browser/proxy recovery path. Empty application shells and
challenge pages do not count as usable content. The default remains `browser`, so
authenticated workflows keep their existing behavior.
For map and crawl-site results, an HTTP 200 challenge or empty page returns a structured
`CHALLENGE` or `EMPTY` failure. A map may still succeed when an empty seed leads to usable
sitemap pages; failed crawl pages do not enter change tracking.

The crawler normalizes `text/markdown` responses to HTML so company facts and
discovery links survive the existing extraction pipeline.

The HTTP path sends no cookies or credentials. It checks the address used by the
socket, rejects private and special-use destinations, permits only default HTTP(S)
ports, and follows at most four same-company redirects without HTTPS downgrades.
Each HTTP operation has an eight-second deadline and a two-MiB response limit.
HTTP 404/410 metadata responses skip missing sitemaps or robots files without
opening a browser for the error page. Callers still own business eligibility and
first-party evidence checks; an HTTP 200 alone is not proof of enterprise scale.

## Crawl politeness

A per-host throttle spaces same-host requests, so a crawl never hammers one target
regardless of wave concurrency: concurrent requests for a host queue into separate
time slots, and jitter keeps the cadence from looking mechanical. Each host is spaced
by the longer of HyperCrawl's delay and the site's robots.txt `Crawl-delay`, capped at
60 seconds.

```bash
HYPERCRAWL_CRAWL_DELAY_MS=250    # HyperCrawl's min ms between requests to a host (server default 250; 0 = off)
HYPERCRAWL_CRAWL_JITTER_MS=63    # extra random spacing; defaults to a quarter of the delay
HYPERCRAWL_CRAWL_BUDGET_MS=55000 # whole escalation ladder per page (direct -> residential -> unblocker); default 55000
```

The page budget is one deadline for every rung of a page fetch, including the
waits between them and the crawl tool's EMPTY-shell `load` retry. Each rung is
handed the time left and caps its own navigation with it, a rung that would start
with under 5s left is skipped, and the managed unblocker request is aborted at the
deadline. A page that has no usable HTML by then fails with a `TIMEOUT` envelope
naming the rungs it tried and skipped, instead of running past the MCP client's
60s limit and coming back as a reply-less timeout (#230 AC5).

`hypercrawl_crawl` does not advertise a page clock. A crawl with no `budgetMs`
lets each rung keep its own timeout. A positive `budgetMs` is still accepted:
anything under 45 seconds is raised to 45 seconds, and a longer one is kept, up
to 300 seconds. `POST /v1/crawl` does the same and does not list the field.

The primitives are `HostThrottle` in `packages/core/src/throttle.ts` (per-host,
concurrency-safe, injectable clock) and `RobotsDelayCache` in
`packages/core/src/robots-delay.ts`. See "Politeness covers every request the fetch
pipeline sends" and [`docs/crawler-policy.md`](docs/crawler-policy.md).

## Job boards: per-ATS adapters

A company's careers page is almost never its job board, and reading the page instead of the
board does not fail loudly — it returns a confident wrong answer. Three shapes, all measured
on 2026-09-14:

| Shape | What the page shows | What the board has |
|---|---|---|
| Listings inside a web component | a "Job Board" heading and **zero** roles | 11 roles behind an ADP `<recruitment-current-openings>` element |
| Marketing subset | 4 job links | 152 on the Greenhouse board |
| Token absent entirely | `?gh_jid=...` links proxied through the company's own domain | Greenhouse, board token nowhere in the HTML |

`packages/core/src/ats.ts` turns a careers page into the one URL that lists every role:

```ts
import { detectAts, jobsEndpoint, parseJobs, matchesHiringFingerprint } from "@hypercrawl/core";

const det = detectAts(html, pageUrl);       // { vendor, token?, params?, signals }
const url = jobsEndpoint(det);              // complete listing URL, or null
const jobs = parseJobs(det.vendor, body);   // normalized AtsJob[]
matchesHiringFingerprint(jobs);             // { matches, aiRoles, supportingRoles }
```

Recognized: Greenhouse, Lever, Ashby, Workday, iCIMS, Workable, SmartRecruiters, Teamtailor,
ApplicantPro, ADP Workforce Now, BambooHR, Recruitee, JazzHR.

Three rules the module is built around, each from a failure that actually happened:

- **Detection is domain-anchored.** Matching a bare vendor word reported a company as a Lever
  shop because its About text said "We leverage technology". Every rule matches a vendor
  *domain*, and there is a regression test on that exact sentence.
- **A vendor without a token is a real answer.** `gh_jid` proves Greenhouse even when the board
  name is absent, so `detectAts` returns `{ vendor: "greenhouse" }` with no token and
  `jobsEndpoint` returns `null` rather than fabricating a board name. Guessing tokens from
  company names was tried against 40+ boards and resolved none — a 22-token batch was rerun
  on 2026-09-15 and returned `404` on all 22, twice — and each `404` is indistinguishable
  from "this firm has no openings".
- **Keep the host you found; never rebuild it from the token.** An iCIMS tenant is not
  derivable from the company domain: arcfield.com runs `careers-arcfield1`, peratonlabs.com
  sits on the parent `careers-peraton`, and metrostar.com's Greenhouse board is
  `metrostarsystems`. Detection puts the portal hostname in `params.host` and `jobsEndpoint`
  uses it verbatim. This matters because `*.icims.com` is **wildcard DNS** — a guessed
  `careers-arcfield` resolves, looks right, and only fails when something fetches it, so DNS
  cannot be used to confirm a tenant.
- **iCIMS is read with plain HTTP, never a browser, and it is paginated.** The classic
  listing at `/jobs/search?ss=1&pr=0&in_iframe=1` is server-rendered HTML, twenty cards a
  page — but it carries a frame-buster, so *rendering* that URL redirects to a branded
  wrapper whose listing sits in an `<iframe>` the renderer never returns. Rendered, six live
  boards came back as "no roles"; fetched plain, they held 1,964 (Peraton alone was 31
  pages). The sweep pages `pr=` until a page adds nothing, dedupes on req id, and reports
  `pages` on the result. Tenants on iCIMS Career Site 2.0 (arcfield, tistatech, mcdean) answer the classic
  URL with a 159-byte `window.top.location.href` stub naming their vanity portal; the adapter
  reads that URL and then **renders the portal page by page** (`?page=N`, ten roles a page,
  titles from `a.job-title-link`, the paginator label as the stop signal), so those boards are
  read too. The cost is real: one browser render per page, so arcfield's 170 roles are 17
  renders. Rendered reads cap at 50 pages and plain reads at 100; a capped result carries
  `truncated: true` and its `jobCount` is a floor. A portal that does not render as a job
  list stays `needs_render` — an honest gap beats a confident zero.
  `isMachineEndpoint` lives in core beside `jobsEndpoint` so a vendor cannot be promoted to
  plain-fetch in one place and left routed through the renderer in another. Each plain fetch is
  bounded at 30 s: with up to a hundred sequential page fetches per board, one host that
  accepts the connection and never answers would otherwise park the whole sweep.
- **Go-to-market and test/QA titles never satisfy the AI leg of the hiring fingerprint.** An
  "AI Sales Executive" beside one data engineer reported the RS21 shape at a firm with no AI
  builder open (cvpcorp.com, 2026-09-15), and an "Integration & Test Automation Engineer (AI
  Platform)" did the same at arcfield.com — a verification seat on something already built.
  Sales, marketing, business development, evangelist, partnerships, customer success,
  recruiting, test, QA and SDET titles are excluded from the AI leg only; support roles are
  not filtered. That hire may be a signal of another kind — it is not the
  platform requisition `matchesHiringFingerprint` exists to find.
- **Use the API, not the rendered board.** The Greenhouse JSON API answered in 1.1s against
  22.7s to render the same board in a browser, and it is complete where the page is truncated.

### Sweeping many companies: `hypercrawl jobs`

```bash
hypercrawl jobs darkwolfsolutions.com metrostar.com e-source.com [--json] [--concurrency N]
```

A page that names a vendor but not its board is **held, not returned**. The sweep keeps
trying the remaining candidate URLs and only falls back to that weak hit when nothing
stronger turns up — because the apex careers page often carries just a vendor marketing
link while the careers subdomain carries the portal. arcfield.com's `/careers` says only
`www.icims.com`; `careers.arcfield.com/jobs` says `careers-arcfield1`. Returning on the
first hit reported `vendor_without_token` for a board one URL away. The cost is that a
weak-hit domain now spends every candidate URL before answering.

For each domain it finds the careers page, identifies the ATS, reads the real board, and
reports whether the hiring fingerprint fired:

```
matched               darkwolfsolutions.com  greenhouse/darkwolfsolutions · 126 roles · AI: AI Software Engineer, …
vendor_without_token  metrostar.com          greenhouse · board identifier is not on the page (signal: gh_jid=7994192003)
needs_render          rs21.io                adp · serves an HTML board; render <url> to read it
```

**The status vocabulary is the point.** A sweep that prints zeros gets read as "these
companies aren't hiring", and on 2026-09-14 that exact misreading was produced four times
in one session by four *different* bugs — wrong board tokens, a shell-quoting error, a
throttled proxy, and a careers page rendering its listings inside a web component. So
exactly one status means "no":

| Status | Meaning |
|---|---|
| `matched` | Board read, fingerprint fired |
| `no_signal` | **Board read, fingerprint did not fire — the only "no"** |
| `unreachable` | No careers page answered |
| `no_ats` | Careers page read, no ATS behind it |
| `vendor_without_token` | ATS known, board identifier absent from the page |
| `needs_render` | Board located but served as HTML — render it |
| `empty_board` | Board read and understood — no open roles at all |
| `blocked` | A page answered, but it was a bot challenge, not the careers page |
| `unreadable` | Board answered but the payload could not be parsed |

Three of those distinctions are load-bearing. `empty_board` is a finding ("we read it, they
have nothing open"); `unreadable` is not ("our parser broke") and carries no `jobCount`,
because claiming zero would be a number we cannot support. And `blocked` is the opposite
conclusion from `no_ats` — we were turned away, not told the firm has no board.

**Sequential by default.** Each capture launches a browser (~6 processes, ~460 MB); a dozen
in flight exhausts a 2 vCPU / 4 GB host, and the residential proxy throttles concurrent
tunnels on top of that. `--concurrency` exists, but raising it is a decision, not a
convenience.

## CAPTCHA as an escalation rung

The escalation waterfall is `specialist → direct → captcha → residential → unblocker`. When the
direct fetch is blocked **and** the page
carries a solvable captcha widget (reCAPTCHA v2/v3, hCaptcha, Turnstile — detected by
`detectCaptcha`), the page is re-fetched with solving enabled on the _current_ IP before any
residential bandwidth is spent. Rotating the exit does not clear a captcha widget, so solving first
is both cheaper and more likely to work.

The rung is gated on a solver being configured — set `HYPERCRAWL_CAPTCHA_API_KEY` (CapSolver). With
no key the rung stays absent and the waterfall is unchanged, so the paid solver never fires by
accident, and never on a plain IP-reputation or JS-challenge block (only on a real captcha widget).
Previously the CapSolver adapter was reachable only from the autonomous agent; it is now an
automatic step in the fetch path.

The same waterfall handles browser navigation failures. If the direct browser times out or rejects
the navigation, HyperCrawl tries the configured residential route and then the managed unblocker.
If no fallback returns HTML, the caller receives the underlying navigation error. This keeps a
single bad route from failing a crawl before its configured recovery tiers can run.
The CLI supplies its session-aware renderer through `renderHtml`, inside this pipeline.
The `fetchHtml` dependency override replaces the entire pipeline and is reserved for callers
that supply their own recovery or tests.

### Tier 2: the managed unblocker

The `unblocker` rung is a provider-agnostic managed web unblocker (`core/src/unblocker.ts`),
configured by env and inert without a key:

```bash
HYPERCRAWL_UNBLOCKER_PROVIDER=brightdata   # scrapingbee (default) | brightdata | oxylabs | generic
HYPERCRAWL_UNBLOCKER_API_KEY=<token>
HYPERCRAWL_UNBLOCKER_ZONE=hypercrawl_unlocker   # REQUIRED for brightdata (its /request API is zone-scoped)
# HYPERCRAWL_UNBLOCKER_ENDPOINT=...             # optional override; required for the generic template
```

Bright Data's Web Unlocker is `POST /request { zone, url, format:"raw" }` with a Bearer token; the
`zone` is mandatory, so the tier stays inert until it is set (no unscoped request is ever fired).
Verified live against a Cloudflare-protected fortress (g2.com returned full content, no challenge).
LinkedIn is intentionally NOT served here — Bright Data gates it. It uses the current Chrome Collector connection (see [LinkedIn setup](docs/linkedin-current-profile.md)).

## Database-backed capabilities and bootstrap

The standalone run-data MCP controllers register `hypercrawl_run`,
`hypercrawl_run_get`, `hypercrawl_run_list` (newest first, optional status filter:
queued, running, succeeded, failed) and `hypercrawl_dataset_get` over injected store operations.
They resolve the tenant for every call, reject missing scope before store access,
and project the response fields explicitly. Dataset pagination is limited to
1,000 items and PostgreSQL's integer offset range. An `onError` callback receives
internal failures; caller responses and default logs omit database query details.
These controllers remain inactive until the reviewed process wiring registers them.
The standalone schedule controllers add `hypercrawl_schedule_create` and
`hypercrawl_schedule_list`. They admit registered run kinds, retain optional
timezone/input/enabled values, and return the public schedule fields.
`hypercrawl_schedule_set_enabled` pauses or resumes one schedule and reads it back,
so a missing or other-tenant schedule ID is reported as not found instead of success.
`hypercrawl_schedule_delete` removes a schedule (runs it already enqueued continue). Scope and
error handling use the same per-call boundary as the run-data controllers.
They also remain inactive until process registration.
The webhook controllers add `hypercrawl_webhook_create` and
`hypercrawl_webhook_list`. Signing keys require at least 32 UTF-8 bytes, and
subscription URLs require HTTPS. Both responses select public fields explicitly,
so extra signing-secret fields returned by a store stay private. `hypercrawl_webhook_set_enabled` pauses or
resumes a subscription and `hypercrawl_webhook_delete` removes it together with its delivery
history; both return "not found" rather than success when the tenant has no such webhook. `registerRunTools`
combines all twelve standalone controllers with one per-call tenant boundary.
Registration in the application process follows in the integration slice.


Run `npm test -- packages/mcp-server/src/run-data-tools.test.ts` for actual MCP
transport checks of validation, tenant changes, response fields, and error handling.


`DatasetStore` creates or reuses one result container per run, appends consecutive
item sequences, and replaces retry results in one transaction. Pass the request's
tenant transaction for app access. Service operations still bind the tenant and
record IDs, require an active tenant, and reject conflicting reciprocal run links.
Dataset creation does not set `runs.dataset_id`; claim-fenced RunStore completion
owns publication.
Empty writes check ownership; deleted tenants return no reads and reject writes.
Pagination accepts non-negative PostgreSQL integers and defaults to 100 items.
Use valid record UUIDs and JSON-serializable item arrays; creation requires a nonempty name.
Run `npm test -- packages/registry/src/datasets.test.ts` for SQL-seeded runs, restricted
runtime roles, concurrency, pagination, replacement rollback, and tenant boundaries.

Configure `DATABASE_URL` for learned templates, capability memory, saved login sessions,
the native account pool, API keys, and stateful `track=true` crawl baselines. Saved sessions
and platform accounts also require `SESSION_ENC_KEY`. Lazy database clients allow imports
without a database, but a database-backed operation can still fail when it accesses storage.
For runtime access, grant the configured login membership in `hypercrawl_app` and
`hypercrawl_service`; the login should use `NOBYPASSRLS` and `NOINHERIT`.
`withTenantContext` rejects missing or blank tenant IDs, assumes `hypercrawl_app`
inside its transaction, and restores the prior connection role and tenant setting on commit
or rollback. Background `getDb()` connections assume `hypercrawl_service` at startup.
The service client preserves a single URI `options` value and appends its required
role after those settings. It rejects duplicate values, null bytes, or an unmatched
trailing escape before connecting. Test the boundary with
`npm test -- packages/db/src/__tests__/role-boundary.test.ts`; with Docker available,
the suite migrates ephemeral Postgres and authenticates as a restricted shared login.
The server reports `tracking.error` and `saved: false` when tracking has no snapshot store;
authenticated REST routes report an unavailable key store when no database is configured.

For a **fresh dedicated HyperCrawl database**, run these commands from the repository root
with an administrator connection that can create the bootstrap roles:

```bash
export DATABASE_URL='postgresql://.../hypercrawl_db'
npm run db:rls-bootstrap --workspace @hypercrawl/db
npm run db:migrate --workspace @hypercrawl/db
npm run db:rls-bootstrap --workspace @hypercrawl/db
```

The first bootstrap creates roles and `current_tenant_id()` for migration policies. The
Drizzle journal includes the existing 0004 schema move, so `db:migrate` moves the dedicated
database's tables into `hypercrawl`. The second bootstrap applies grants and credential-column
restrictions. The DB scripts belong to `@hypercrawl/db`; the root package has no `db:*` scripts. Keep the default
search path through the historical migrations, which reference `public.tenants`, then seed
the configured tenant in `hypercrawl.tenants`. Create the matching user row before minting
an API key.

Migration 0004 now has a matching schema snapshot for later Drizzle generation. Its compact
JSON preserves the generated object; a regression compares it with the runtime schema and
executes the real journal-driven migrator against an ephemeral Postgres. Historical SQL
0000 through 0004 stays unchanged. Current bootstrap SQL requests `BYPASSRLS`; check that
your database administrator can create that role before using this sequence on a managed provider.

### Run schema prerequisite

Migration 0005 adds the `hypercrawl.runs` queue table, including an expiring claim token,
claim indexes, and a `(tenant_id, id)` key for later same-tenant result references. Its RLS
policy isolates the app role, and `FORCE ROW LEVEL SECURITY` also constrains table owners.
Service workers require the privileged service role; the queue tools and workers arrive in
later parts of the run-primitives stack.

The new migration installs `hypercrawl.current_tenant_id()` and rebinds the existing tenant
policies to that helper. Historical SQL 0000 through 0004 remains unchanged, and bootstrap
keeps the public helper that those historical migrations need. The added compact snapshot
matches the generated ten-table schema. Fresh and existing dedicated database migrations,
RLS isolation and public-helper shadowing have regression coverage.

### Dataset schema prerequisite

Migration 0006 adds one result dataset per run. Composite foreign keys bind a dataset to
its tenant's run and a run's result pointer to its tenant's dataset. Knowing another tenant's
UUID cannot create either association. The `(tenant_id, id)` dataset key supports ordered
items in the next schema part, and forced RLS isolates dataset access for the app role and
ordinary owners. Dataset storage APIs and the executor arrive in later parts.

### Dataset item schema prerequisite

Migration `0007_dataset_items_schema.sql` adds ordered JSON results with a unique
sequence number per dataset. The composite tenant/dataset foreign key rejects
cross-tenant attachments and cascades dataset deletion to its items. The app role
can read and write its tenant's rows; forced RLS also constrains table owners.
Pagination and publication APIs follow in later run-primitives slices.

### Schedule schema prerequisite

Migration `0008_schedules_schema.sql` stores tenant-owned cron definitions, the
timezone, run input, and the next due time. App-role access uses forced RLS;
the enabled/due index supports a later service-role scan across live tenants.
This schema slice does not start a scheduler or enqueue work.

### Webhook subscription schema prerequisite

Migration `0009_webhooks_schema.sql` adds tenant-owned event subscriptions with
forced RLS and a composite tenant/id key for future delivery associations.
The store and transport slices will validate public URLs and deliver signed
events; this migration only creates the storage boundary.

Database schema tests share transaction-local role and tenant setup in
`packages/db/src/__tests__/schema-test-helpers.ts`. Each assertion rolls back its
writes; owner checks transfer real table ownership before reading without a
tenant context, then roll back the role and ownership changes in the same
transaction. New table slices can reuse these checks alongside compact,
complete generated snapshots to keep their diffs within the review budget.

### Webhook delivery storage prerequisite

Migration `0010_deliveries_schema.sql` creates tenant-owned delivery records with
a composite tenant/subscription foreign key, cascade deletion, and forced RLS.
Run associations, retry claims, and the delivery worker follow in separate slices.

Migration `0011_delivery_run_link.sql` adds an optional run association with a
composite tenant/run foreign key. Deliveries may omit the run; a linked run must
belong to the subscription's tenant, and deleting it removes its deliveries.

Migration `0012_delivery_retry_state.sql` adds delivery status, attempt count,
next retry time, response status, and creation time. New rows start pending with
zero attempts. Claim leases and queue indexes precede worker integration.

Migration `0013_delivery_claims.sql` adds nullable claim tokens and expiry times
and indexes processing leases. The later store will fence expired claims before
renewal or delivery outcomes.

Migration `0014_delivery_outbox_indexes.sql` enforces one delivery per
subscription/run pair and indexes status plus next attempt time for the global
due scan. This completes the run-primitives schema; stores and workers follow.

Migration `0015_oauth_tokens.sql` adds storage for the MCP OAuth connector:
authorization codes, access tokens and refresh tokens in one tenant-owned table
with forced RLS. Each row holds a sha256 hash and never the raw value, and the
bootstrap hides `token_hash` from the app role. Rows record the tenant, user,
client and resource the consent step approved. A `family_id` links a code to the
tokens issued from it, so the server can revoke the whole chain when it detects
reuse. The OAuth endpoints that write these rows ship in a follow-up PR.

Runtime store tests use `packages/registry/src/runtime-test-helpers.ts`: the
fixture applies the full migration sequence, creates a restricted login, and
configures worker access through the service role. Tenant assertions call the
production app wrapper. Teardown closes the runtime pools and restores the
prior environment; failed setup also stops its container.

The run-primitives schema and restricted app/service clients include the
reviewed cron helper. Schedule storage and atomic firing follow in separate
changes. Check the combined base with the cron and runtime-fixture test files.

The run-primitives schema and restricted runtime fixture now include the reviewed
webhook URL guard. Subscription storage follows in a separate change. Check this
combined base with the URL-guard and runtime-fixture test files before integrating
storage or delivery code.

`RunStore.get` and `list` hide retained runs when their tenant is soft-deleted.
The read query checks both the supplied tenant ID and its current active state;
app-role reads also use the caller's transaction tenant. Status filters, limits,
and live-tenant results retain their existing behavior.

`RunStore` enqueues jobs for live tenants and claims queued or expired jobs across
tenants with PostgreSQL `SKIP LOCKED`. Workers lock the tenant before the run and
skip tenants undergoing deletion. Claim renewal and retry require the current
token and an unexpired lease. Production expiry checks use the database clock
after connection and row-lock waits; tests can pass an explicit clock.

`RunStore.fail` commits terminal error, attempt cost, and enabled matching webhook
deliveries in one transaction. Expired or replaced claims and deleted tenants
cannot publish a failure. Outbox inserts use batches of 1,000; a later batch
failure rolls back the terminal update and earlier deliveries.

`RunStore.complete` accepts only a dataset owned by the claimed run and tenant.
`completeWithResults` creates or replaces that run's dataset, ordered JSON items,
terminal state, cost and webhook outbox in one transaction. Both paths check
reciprocal ownership. Result writes use batches of 1,000 and retain JSON `null`.
Both completion paths capture their inputs before database waits; claim writes
also copy an explicit test clock before waiting. Result publication requires a
nonempty name and an int32 item count, then snapshots all
JSON values. Invalid items stop before writes; a later database batch error,
outbox error, or lease expiry before the terminal update rolls back publication
and leaves the run pointer unpublished.

Run publication and `DatasetStore` share the same tenant and run ownership checks.
A dataset can hold results before publication; the run's claim-fenced completion
sets the pointer. Request reads use the app role's tenant transaction, while worker
publication uses the service role. The integration suite checks both paths against
real restricted PostgreSQL logins, including reused containers and foreign reads.

`RunExecutor` dispatches queued jobs by their registered kind with the claimed
tenant and run IDs. The default policy allows three attempts and renews claims
at one third of the lease. Claims and heartbeats use PostgreSQL time. Failed
billable attempts retain their cost; successful attempts publish results atomically.
Explicit lease loss stops publication, and only one renewal can be in flight.
Polling and heartbeat timers accept at most 2147483647 milliseconds. Longer
database leases require an explicit heartbeat within that timer limit.
`onError` observes attempt and heartbeat errors; `onLoopError` observes queue errors.
Throwing or rejected diagnostic callbacks leave persistence running. Default logs
identify the phase and run ID without including SQL parameters or crawl input.
Publication errors use a fixed tenant-visible message. Default log metadata uses
the captured claim ID even if an observer changes the diagnostic row.
`stop()` finishes the current background job and leaves the next queued job
unclaimed. Process owners can await `stopAndWait()` before closing database or
browser resources; it resolves after the active polling loop finishes its claim
renewal and result publication. Idle and repeated shutdown calls are safe.

Publication errors use a fixed tenant-visible message. `stop()` finishes the
current background job and leaves the next queued job unclaimed. Process owners
await `RunExecutor.stopAndWait()` before closing resources so claim renewal and
publication finish first. Default logs keep the captured claim ID even if an
observer changes the diagnostic row.
Run `npm test -- packages/registry/src/executor.test.ts` to check dispatch, billing,
lease renewal, database-error recovery, and stopping against restricted PostgreSQL.
Shutdown checks hold a real publication row lock for both immediate and scheduled
polling loops and verify that shutdown waits for the terminal state and dataset.

The standalone MCP run handlers build dependencies for each job inside its claimed
tenant context. A host supplies a factory that constructs fresh fetch and acquire
dependencies, including the acquire runner, there. Creating handlers during an
HTTP request does not bind later jobs to that request's tenant. `crawl` publishes
one markdown or HTML item; `acquire` preserves records and billed cost, and raises
a billed attempt failure when acquisition reports a block. These handlers remain
inert until the process runtime wires them into an executor.
Run `npm test -- packages/mcp-server/src/run-handlers.test.ts` to check concurrent
tenant isolation, result normalization, and dependency failures.

The run-controller and per-job-handler tree includes the reviewed cron parser and
tenant-scoped `ScheduleStore` CRUD APIs. Schedule dates use the configured timezone;
advancement snapshots a supplied date before database waits. App-role calls use
the tenant transaction, and service-role reads hide schedules of deleted tenants.
Process worker startup follows in a later integration slice.
Run the registry `cron.test.ts` and `schedules.test.ts` suites with the MCP handler
and controller suites to check this dependency integration.

The handler runtime dependencies also include the reviewed atomic schedule firing
and `Scheduler`. Due firing checks live tenants after waits, creates one deduplicated
run, and advances the schedule in the same transaction. A failed transaction leaves
the scheduled time available for retry. The scheduler prevents overlapping ticks
and reports failures through an explicit observer; default logs use fixed text.
Run `schedules-fire.test.ts` and `scheduler.test.ts` with the preceding integration
suites to verify these dependencies. Process startup remains a later slice.

The handler dependency tree includes the reviewed executor and scheduler drain
APIs. `Scheduler.stopAndWait()` stops future ticks and awaits the active interval
tick, including asynchronous error reporting. Repeated and idle calls are safe.
Direct manual ticks remain caller-owned. The shutdown suites hold handler work,
PostgreSQL publication locks and pool waits to check completion before teardown.

Webhook dependency integration begins with the reviewed HTTPS and public-network
URL guard. The registry exports `validateWebhookUrl` so adapters can validate a
destination before entering a tenant transaction. Validation checks all DNS
answers and rejects credentials, local hosts and reserved address ranges.
Delivery must validate again and pin its connection to the resulting addresses.
Run `webhook-url-guard.test.ts` with the preceding handler runtime suites; the
subscription store and delivery worker follow in separate slices.

The handler consumer tree now includes the reviewed webhook subscription and
admission store. Creation validates runtime inputs and DNS, locks a live tenant
before persistence and omits signing secrets from public views. Delivery
admission locks same-tenant references and preserves replay behavior for a
webhook/run pair. The subscription and admission suites exercise restricted
Postgres roles, pool waits and concurrent deletion or disabling. Delivery claims,
fenced outcomes and transport follow in the next integration slices.

The consumer now includes the reviewed leased claim and fenced outcome paths.
Claims lock live tenant, enabled webhook and due delivery rows with `SKIP LOCKED`
and receive fresh tokens. Acknowledgments bind the tenant, delivery and webhook,
check the current token and recheck expiry after database or lock waits. Restricted
Postgres tests cover concurrent claims, pool waits, deletion, disabling and stale
outcomes. The source and both suites match the reviewed delivery outcome slice. The executor
shutdown fixture holds scheduled claims until queue setup finishes, so the test
does not race its own row locks before checking publication drain.

After migrations, an administrator can run `npx tsx packages/db/scripts/seed-runtime.ts`
with `DATABASE_URL` and an explicit, nonempty `HYPERCRAWL_TENANT_ID`. Set
`HYPERCRAWL_BOOTSTRAP_FIREBASE_UID` to create a synthetic bootstrap user when needed.
The seed runs in one transaction against `hypercrawl`: it creates missing rows,
preserves existing tenant and user fields, and rejects a soft-deleted tenant or a
user whose active tenant differs (including an unassigned user). Concurrent seeds
cannot move a user between tenants. The script prints fixed diagnostics without
connection details. Deployment integration remains a separate step.

The exported `seedRuntime(admin, options)` helper accepts an administrator `pg.Pool`
or an idle connected client. The caller owns that connection's lifecycle. Run
`npm test -- packages/db/src/__tests__/seed-runtime.test.ts` to check creation,
repeat runs, rollback, deleted tenants, and concurrent claims in ephemeral Postgres.

### Embedding in a host application's database

HyperCrawl stores its runtime tables in the Postgres schema `hypercrawl`. This schema
boundary does not make the historical migration sequence safe to run against an occupied
host database.

EngageMate is the first consumer to do this. It runs HyperCrawl as part of the application rather
than as a service on the far side of the network, so both share one Neon database.

HyperCrawl names four tables `users`, `sessions`, `api_keys` and `tenants`, which a host
application may already use. Migrations 0000 through 0003 create unqualified tables and
reference `public.tenants`; 0000 uses `CREATE TABLE IF NOT EXISTS` for the collision-prone
common names. Applying those migrations to
an occupied host database can reuse host tables before migration 0004 moves them. Use a
dedicated database for the bootstrap sequence above. A host integration needs a migration
path that preserves the host's tables before it applies the historical files.

The existing schema migration and grants have narrower guarantees:

**Migration 0004 checks two legacy ownership markers.** It moves the nine tables when it
finds both `public.registry_entries` and `public.capability_memory`. It uses
`ALTER TABLE ... SET SCHEMA` to retain rows, indexes, constraints and policies. Earlier
migrations can create both markers in a host database, so this check does not prove that
the other public tables belong to HyperCrawl.

**The RLS bootstrap grants against `hypercrawl`.** These grants used to target `public`, which was
safe while HyperCrawl owned its database. Inside a host database, `GRANT ... ON ALL TABLES IN
SCHEMA public` would give `hypercrawl_service` and `hypercrawl_app` full read and write on every
table the host owns, and the `ALTER DEFAULT PRIVILEGES` beside it would extend that to every table
the host creates later. Keep these statements schema-qualified when you edit them.

### Mac MCP execution on GCP

`deploy/gcp/remote-stdio.py` launches the deployed CLI through the SSH alias
`hypercrawl-gcp`. Configure that alias with the VM address, SSH identity and verified
host key. The launcher requires noninteractive SSH and permission to run Python as
`hypercrawl`; it never falls back to a local browser.

The remote process reads the running `hypercrawl.service` environment in memory,
requires proxy configuration and the existing `local` tenant, and keeps credentials
on the VM. Each MCP connection gets its own stdio process and Collector bridge port;
if a competing process claims that port before startup, initialization fails rather
than attaching to that process. Closing stdin ends the remote process. Browser
sessions and saved account context belong to the VM. A Mac Chrome Collector is not
connected by this transport.

The personal Codex plugin can invoke this launcher from its `scripts` directory.
Update both the plugin source and its installed cache, then reconnect the MCP client
or start a new task. Existing connected clients retain their original process.
Validate with MCP initialize, tools/list, and a crawl of an IP echo endpoint; compare
the returned address with the configured proxy exits.

### Hermes connection repair

The hosted Hermes connector uses `https://hypercrawl-mcp.teamnebula.ai/mcp`
with OAuth. It exposes `hypercrawl_status`, `hypercrawl_list_tools`, and
`hypercrawl_call`; the latter dispatches the REST operations listed by the connector.
Configure and authorize it from the Hermes home used by the affected gateway:

```bash
hermes mcp add hypercrawl --url https://hypercrawl-mcp.teamnebula.ai/mcp --auth oauth
hermes mcp login hypercrawl
hermes mcp test hypercrawl
```

The gateway's systemd unit loads `$HERMES_HOME/mcp.env`. A standalone `hermes`
command does not load that file by itself, so source it before testing a server
whose header uses an environment variable:

```bash
set -a
. "$HERMES_HOME/mcp.env"
set +a
hermes mcp test nebos
```

Without that source step, `hermes mcp test nebos` can send an empty or stale
`NEBOS_MCP_TOKEN` and return `401` even while the running gateway is healthy.
The successful test should show transport connection and tool discovery. Keep
the file mode `0600` and do not copy its values into chat or shell history.

On a remote VM, forward the callback port printed by `mcp login` before opening
the authorization URL. Keep the login process alive until authorization finishes.
Hermes stores the client registration and refreshable OAuth credentials under
`$HERMES_HOME/mcp-tokens/`; protect those files with mode `0600`.

Check the caller's endpoint before replacing a key:

| Connection | Credential | Verification |
| --- | --- | --- |
| Hosted connector at `hypercrawl-mcp.teamnebula.ai/mcp` | OAuth access token and refresh token | Initialize, discover tools, then invoke a crawl |
| Engine REST routes at `https://<vm-host>/v1/*` | Tenant `hc_` API key with the route's scope | Authenticated `POST /v1/crawl` |
| Legacy engine route at `https://<vm-host>/crawl` | Engine's configured `HYPERCRAWL_REST_TOKEN` | Authenticated `POST /crawl` |

For the hosted connector, a public crawl probe takes this argument shape:

```json
{"tool_name":"post_v1_crawl","arguments":{"body":{"url":"https://www.iana.org/help/example-domains"}}}
```

Pass it to `hypercrawl_call`, then check the returned HTTP status and page content.
The OpenAPI bridge's `HYPERCRAWL_URL` includes `/v1`; direct scripts that append
`/v1/crawl` need the engine origin without that suffix. A URL pointing at
`127.0.0.1:9870` requires a listening service on the **caller** VM.

Inspect the active gateway's `config.yaml`, `.env`, routed profile, and systemd
`EnvironmentFiles` for conflicting settings. Remove duplicate URL or token entries
and replace placeholders from a validated protected credential source. Preserve the
legacy `/crawl` credential when repairing a tenant API key. Reload the affected
client after changing its MCP configuration. A successful `/health` response or
tool listing does not establish crawl access; check a real crawl and confirm that
an invalid API key returns `401`.

### Stored cookies through MCP

`hypercrawl_cookie_sync` reports the cookie source and count without returning
cookie values. It prefers a connected Collector. When the Collector is
unavailable, not connected, or returned nothing, the result says so, includes
the stored session's saved time and age, and marks a session older than 14 days
`stale: true`. A stored session that previously landed on a sign-in page, or
whose authentication cookie is past its expiry, is an error rather than a
success. Permission refusals and session-store failures remain errors.

A verified Collector save also appends a `session.saved` notice to
`hypercrawl_events` (domain, cookie count, saved time, `verified: true`). That
notice never includes cookie values.

Use `hypercrawl_auth_list` to inspect saved domains, and `hypercrawl_crawl` or
`hypercrawl_browser_open` with `authDomain` to use the login on the server.
Saved lookups remain tenant scoped. LinkedIn retains its current Chrome profile
reader. Regression coverage: `npm test -- packages/mcp-server/src/cookie-access.test.ts`.

#### ENG-1540 acceptance checklist

HyperCrawl side (this repo, already on `main` via PR #501):

1. `npm test -- packages/mcp-server/src/cookie-access.test.ts` — Collector preferred, stored-session fallback on `bridge_unavailable`/empty, no cookie-value disclosure, tenant isolation, LinkedIn profile path, permission/store errors.
2. Metadata listing only: `hypercrawl_auth_list` and `GET /v1/sessions` (domain/account/count/times — never values).
3. Cookie-backed use path: `hypercrawl_crawl` / `hypercrawl_browser_open` with `authDomain` (or host-matched saved session).

External gate (out of this repo — required to close Linear ENG-1540):

4. Screddyice/backdoor `products_mcp` gateway must expose session list + cookie-backed URL-only crawl in its **read** policy for Muse (catalog is otherwise public search/crawl only).
5. After that gateway release: Muse session-list / cookie-backed read and Hermes direct MCP cookie access must pass with native receipts. HyperCrawl alone does not close ENG-1540.

### `GET /mcp` answers 405: no standing streams

The HTTP transport is stateless (a server per request), so it has no session to push notifications
into. It answers `GET /mcp` and `DELETE /mcp` with `405 Method Not Allowed` and `Allow: POST`, as the
MCP spec permits; every tool call is a `POST`. Before this, the MCP SDK client opened a `GET /mcp`
event stream after connecting and held it until the 300-second Cloud Run timeout, then reopened it.
NEBOS's long-lived client did that about 290 times a day, so the Cloud Run service was billed about
23.9 hours a day for roughly 800 real requests (ENG-2096). The SDK client treats 405 as "no stream
offered" and carries on. Check: `curl -s -o /dev/null -w '%{http_code}' https://<host>/mcp` prints
`405` (or `401` before authentication).

### HTTP MCP account credentials

A per-user `hc_` API key works on the HTTP MCP endpoint with
`Authorization: Bearer <key>`. The server requires `DATABASE_URL`, resolves the key
on each request, and runs tools in that key's tenant context. Revoked, expired,
unknown, malformed, and deleted-tenant keys fail closed. An unscoped key or a key
with `mcp` retains full MCP access. Session and platform-account adapters use the
authenticated request tenant too.

The existing REST `crawl` and `search` permissions also permit a small read-only
research subset over HTTP MCP. `crawl` allows `hypercrawl_crawl_public` and
`hypercrawl_crawl_site` with markdown intent and without persistent tracking;
`search` allows `hypercrawl_search` with the configured search servers. Research
runs within the key's tenant and can use its saved sessions, as REST crawls do. These keys
cannot use acquisition agents, browser actions, account/session tools, data
intent, `track=true`, per-call `searxngBaseUrl`, or unreviewed tool arguments.
Normal request accounting still applies. Search with `scrape=true` also requires `crawl`, since it reads the
result pages. Combine `crawl,search` when a research caller needs both operations.

The separate `generate_public` permission is a **write** permission. It permits
only `hypercrawl_generate_public` and `hypercrawl_tools` for registry readback,
plus the same MCP setup methods. It does not grant authenticated generation,
browser actions, account/session operations, or crawl/search permissions.
`crawl` and `search` do not authorize generation, despite `public` appearing in
the tool name. Other permission names grant no scoped MCP access.

Research keys support POST requests for initialization, ping, tool discovery,
and the allowed tool calls. Discovery still describes the full server; permission
checks run again on every call. Other methods, GET/DELETE, and JSON-RPC batches
are denied. These limited keys cannot authorize an OAuth grant, which continues
to require full MCP permission.

Firebase callers must have a server-owned `users.active_tenant_id` assignment
pointing to an existing, non-deleted tenant. A valid Firebase token alone no longer
grants access to the process tenant. Provision these assignments before deploying
this change for existing Firebase callers. The shared `HYPERCRAWL_MCP_TOKEN`
continues to identify a deployment-level service caller. The `hc_` prefix is
reserved for database API keys; a shared service token must use another prefix.
Replace any shared service token using `hc_` before adopting this authentication path.

Key provisioning remains an operator command:
`hypercrawl apikey create --tenant <id> --user <id> --name <label>`.
This command requires existing tenant and user rows. This repository does not yet
provide account signup or automatic key creation when a user adds an MCP client.
The SSH-backed stdio plugin uses the service environment and does not exercise
HTTP account authentication.

Focused validation:

```bash
export DATABASE_URL='postgresql://.../host_db'
export DATABASE_CONNECTION_TIMEOUT_MS=10000  # pool wait; default 10 seconds
export DATABASE_STATEMENT_TIMEOUT_MS=30000   # server-side SQL cap; default 30 seconds
export DATABASE_QUERY_TIMEOUT_MS=35000       # client-side query cap; default 35 seconds
npm run db:migrate        # creates the schema and the tables inside it
npm run db:rls-bootstrap  # roles, grants, current_tenant_id(), column revokes
```
npm test -- packages/cli/src/auth-gate.test.ts packages/cli/src/mcp-account-auth.test.ts packages/registry/src/api-keys.test.ts
npm run typecheck
```

The HTTP test uses the real MCP SDK transport for initialize, tool discovery,
overlapping tenant calls, scoped keys, revoked keys, and Firebase mapping.
The registry suite checks key storage and tenant mapping in ephemeral Postgres.
These local checks do not prove the deployed service has this version.

### Anonymous public site-tool generation

`hypercrawl_generate_public({"url":"https://example.com/"})` generates reusable
**extract-only** definitions and saves them in the authenticated tenant's registry.
The strict input accepts only `url`, at most 2,048 characters. Existing tools for
the same hostname and path are replaced, so this is a write operation and is not
idempotent. It uses the configured generation model and may incur model usage.
Generated definitions are stored, never executed by this operation.

The page fetch uses the anonymous `fetchPublicText` path: no saved cookies,
accounts, browser, scripts, proxy/provider recovery, or supplied auth controls.
It permits public HTTP(S) on default ports, validates the address when opening
the connection, bounds redirects to the same company host, and enforces the
existing eight-second and 2 MiB limits. Missing or blocked content fails before
generation; it never falls back to authenticated browsing. Model output must
contain extract tools and match the requested hostname and path throughout.
Invalid or action/API definitions fail before registry storage. Tenant identity
comes from server authentication, never input or model output.

The original `hypercrawl_generate` retains its existing authenticated browser
behavior. Callers that need the anonymous boundary must allow the exact new name,
not all tool names containing `public`. No existing API-key grants are changed.

Local fixture coverage (no model, account, or production calls):

```bash
npm test -- packages/mcp-server/src/public-generate.test.ts packages/cli/src/mcp-research-auth.test.ts packages/mcp-server/src/public-fetch.test.ts
npm run typecheck
```

### Personal MCP setup through NEBOS

The credential broker at `POST /internal/mcp-credentials` supports NEBOS's signed-in
setup screen. Configure a dedicated `HYPERCRAWL_PROVISIONING_TOKEN` on both services;
the existing MCP service token and personal API keys cannot administer this broker.
Set `HYPERCRAWL_AUTH_DISABLED=0`; the server refuses to start with personal
provisioning and the development auth bypass enabled together. Keep the
HyperCrawl Cloud Run service behind IAM. NEBOS forwards personal MCP requests
through `/api/hypercrawl/mcp` using its service identity for Cloud Run invocation.

Create accepts `{tenantId, actorId, name, requestId, neverExpires?}`. The optional
boolean keeps the 30-day default when omitted and stores no expiry when true.
A UUID v4 request ID makes
retries idempotent: repeated requests return HTTP 409 and the record ID, never the
raw key again. List, revoke, and revoke-all use POST to the corresponding subpaths;
list and revoke require the same owner pair, and revoke also takes `id`.
`POST /internal/mcp-credentials/make-permanent` takes the owner pair and `id`; it
clears expiry only for that owner's active, unexpired key. Expired or revoked keys
must be replaced.
Keys start with a 30-day expiry. A successful MCP or REST request renews a
personal key for another 30 days when fewer than 14 days remain. A key left idle
for 30 days expires; the broker does not revive expired or revoked keys. Permanent
keys stay valid until revoked, subject to the same live membership check. Long-lived
agents should make a harmless authenticated status call at least weekly and check
the expiry shown in NEBOS Settings. Renewal still checks the original user's live
workspace membership. Keys carry only the `mcp` permission and belong to reserved
`nebos:<tenantId>` tenants and `nebos:<tenantId>:<actorId>` users. Standalone accounts
are never reassigned or linked by email. The database stores only key hashes.

Set `HYPERCRAWL_NEBOS_AUTHORIZATION_URL` to NEBOS's
`/api/internal/hypercrawl/authorize` endpoint. Every use of a broker key checks the
original user's current workspace membership there with the dedicated broker token.
Missing configuration, removed users, timeouts, and callback failures deny access.
This also applies to REST authentication, so an offboarded user cannot reuse the key
through another transport. Revocation does not depend on that callback succeeding.
Deploy the NEBOS callback before enabling this broker in the setup screen.

## Local agent scaffold is not tracked

`.gitignore` excludes `.claude-harness/` and `.claude/settings.local.json`. The
claude-harness plugin creates that tree per repo and ignores only `sessions/` and two
`memory/` subdirectories, treating the rest as shared state. Here it never became
that: every knowledge file was committed empty and stayed empty, and `session.json`
records one machine's pid and working directory.

Narrow the rule to the plugin's three paths if the tree is ever populated with
something worth sharing. `.claude/settings.local.json` stays ignored regardless,
since it carries hooks that execute local paths.

### PR #151, review part 1

This part carries the following files from the original change. Review and merge the stack in order; later parts depend on the earlier cumulative tree.

- "README.md"
- ".gitignore"
- "docs/USAGE.md"
- "docs/superpowers/plans/2026-08-22-identity-isolation-account-pool.md"

### PR #151, review part 2

This part carries the following files from the original change. Review and merge the stack in order; later parts depend on the earlier cumulative tree.

- "docs/superpowers/plans/2026-08-22-medium-hard-natives.md"
- "packages/core/src/apify.test.ts"
- "packages/core/src/apify.ts"
- "scripts/account-capture-smoke.ts"
- "scripts/instagram-capture-smoke.ts"
- "scripts/tiktok-capture-smoke.ts"
- "scripts/x-capture-smoke.ts"
### PR #149, review part 1

This part carries the following files from the original change. Later parts depend on this cumulative tree through their base references.

- "README.md"
- ".env.example"
- "docs/crawler-policy.md"
- "packages/core/src/escalate.test.ts"
- "packages/core/src/escalate.ts"

### PR #149, review part 2

This part carries the following files from the original change. Later parts depend on this cumulative tree through their base references.

- "packages/core/src/robots.test.ts"
- "packages/core/src/robots.ts"
- "packages/mcp-server/src/deps.test.ts"
- "packages/mcp-server/src/deps.ts"
- "packages/mcp-server/src/index.ts"
- "packages/mcp-server/src/site-tools.test.ts"
- "packages/mcp-server/src/site-tools.ts"

### PR #149, review part 3

This part carries the following files from the original change. Later parts depend on this cumulative tree through their base references.

- "packages/core/src/robots-delay.test.ts"
- "packages/core/src/robots-delay.ts"
- "packages/core/src/throttle.test.ts"
- "packages/core/src/throttle.ts"
- "packages/core/src/index.ts"

The pinned webhook transport returns the HTTP status before closing the agent,
including bodyless responses. Call `response.body.cancel()` to close resources.
A cleanup error remains observable without turning an acknowledged POST into a
network failure that the delivery worker retries.
## Runtime seed integration

The runtime includes the reviewed transactional seed helper in
`packages/db/scripts/seed-runtime.ts`. An operator must provide `DATABASE_URL`
and a nonempty `HYPERCRAWL_TENANT_ID` when invoking it through `tsx`. The optional
`HYPERCRAWL_BOOTSTRAP_FIREBASE_UID` may enroll a new user in that tenant; an existing
user keeps its tenant mapping. A conflicting mapping or deleted tenant rolls back
the seed. Importing the helper opens no connection. Deployment does not invoke it
until the operator opts into database migration.

Runtime seeding captures the validated tenant and optional Firebase UID before it
waits for a pool connection. Caller mutation during that wait cannot change the
privileged seed target. The regression holds the only connection in a real
PostgreSQL pool, mutates the caller input, and checks the persisted tenant and user.

## Opt-in database provisioning

`deploy/gcp/provision-db.sh` runs only with `HYPERCRAWL_PROVISION_DATABASE=1`.
External mode keeps `DATABASE_URL` or `HYPERCRAWL_DATABASE_URL` unchanged, including
provider TLS options. Conflicting URLs or missing configuration fail before local
provisioning. Supply an absolute `DATABASE_URL_OUTPUT_FILE` in a trusted private
directory; the script writes it with mode 0600 and excludes the URL from logs.

Local PostgreSQL requires `HYPERCRAWL_DATABASE_MODE=local`, root, and an existing
OS account selected with `HYPERCRAWL_USER`, with a UID greater than zero. The script refuses a configured runtime
URL in local mode. Its peer-authenticated login uses that OS username, has
`NOINHERIT`, and receives only `hypercrawl_service` and `hypercrawl_app` membership.
Unexpected existing login privileges or database ownership stop provisioning.
The canonical owner, service and app roles must have the expected privilege flags
and no parent memberships. Existing runtime memberships must allow explicit role
selection without ADMIN OPTION or automatic inherited access, including the
per-membership inheritance option in PostgreSQL 16.
This helper creates no cloud resource and does not run migrations or change the
service environment. The tests execute the local role SQL in disposable PostgreSQL.

The deployment template at `deploy/.env.example` lists the opt-in flag, external
mode, runtime URL aliases, private output path, and local service user. Keep the
flag at `0` until the provisioning step is approved. The template uses a
configurable data path so copying it does not bind another host to an operator's
home directory.
## Run consumer webhook transport

The run consumer tree includes the reviewed exact-byte webhook signing and HTTPS
transport helpers. Delivery pins a vetted DNS address, rejects redirects, shares
one deadline across request and cleanup, and waits for owned transport disposal.
The signing and transport source/tests match the reviewed transport integration.
This slice adds no worker startup or outbound delivery.

## Run consumer webhook worker

The run consumer exports the reviewed `WebhookWorker`. Construct it once for the
process, start it after runtime setup, and await `stopAndWait()` before closing
database pools. Its scheduled tick claims one delivery per free network slot,
uses one deadline for URL resolution, HTTPS delivery and response cleanup, and
persists outcomes through the claim token. An acknowledged response keeps its
status even if cleanup fails. Invalid HTTP statuses follow the retry path.

Worker tests cover deadline cleanup, fenced outcomes, restricted PostgreSQL
persistence, and scheduled shutdown drain. This module does not start a worker
on import; CLI and HTTP process wiring must provide lifecycle ownership.

## Run runtime wiring

`buildRunSeams` binds the seven async run, dataset, schedule and webhook tools to
tenant transactions. `createServer` registers them when the process supplies
`runTools`; it binds each callback to that server's verified tenant. Webhook URL
validation runs before the tenant transaction opens. The store accepts an opaque,
tenant-bound preparation receipt and rejects forged receipts or a different
tenant. Existing `create` and `createValidated` calls still validate their inputs. Returned views omit signing
secrets and claim tokens.

The serving process can call `startRunWorkers` once after setup. The factory
validates polling intervals before starting any loop, drains partial startup on
failure, and returns a memoized `stopAndWait()`. Shutdown fences all loops before
awaiting their active work and preserves drain errors. Request-server creation
does not start workers. The CLI connects these seams in a later lifecycle slice.

## Process browser disposal

The consumer uses terminal browser disposal from the reviewed session store.
`disposeBrowserSessionStore()` clears its process sweep timer, rejects new opens,
and awaits pages still opening or closing. Failed closes retain ownership and
capacity so a later disposal can retry them. The store rejects nonpositive,
fractional or nonfinite capacity and TTL settings before opening a page. The process removes a store from
shutdown tracking after disposal succeeds. Sweep and fallback shutdown errors
use fixed messages. HTTP owners inject this shared store into request servers
and dispose it after requests and workers drain.

## Process bridge drain

The consumer includes the reviewed bridge lifetime changes. Server `stop()` and
client `close()` fence new RPCs, reject pending calls, clear deadlines and await
inbound handlers. Each call belongs to the socket that received it; replacement
or disconnected peers cannot settle another socket's calls. The server binds
loopback and retains the occupied-port fallback. Process owners can await this bridge drain after active requests and workers
finish. Tests use actual loopback WebSockets with fake handlers and
send-failure controls.

## MCP callback drain

The MCP server tracks admitted SDK request callbacks. Its `close()` fences new
callbacks and waits for existing callbacks before closing the protocol server.
The drain still waits when a caller disconnects before its tool finishes. Process
owners await server close before disposing shared browser pages or database
pools. In-memory SDK tests cover disconnects, rejected callbacks and repeat close.

## Awaited HTTP request cleanup

The stateless MCP handler exposes `stopAndWait()` for its process owner. It fences
new requests, drains each request's server callbacks, closes transports and
reports cleanup failures. A response disconnect does not discard its cleanup
promise. Factory and connection failures still close the resources already
created. The REST facade returns a promise through body collection and handler
completion so the process can await REST work after a client disconnects.

## Serving process lifetime

`ServeLifetime` gives the CLI one owner for admitted request work and teardown.
Shutdown fences admission, starts the registered stop operations, waits for both
requests and workers, then runs resource disposal in order. Cleanup errors do
not skip later disposal and remain visible to the caller. The shutdown adapter
handles SIGINT, SIGTERM and stdio EOF, including EOF before installation, and
keeps repeated signals attached until drain finishes. The CLI connects its
HTTP and stdio resources to this owner and detaches listeners after programmatic
shutdown as well.

### Serving-process HTTP body collection

`HttpBodyOwner` bounds buffered request bodies to 1 MiB by default and counts raw
bytes before UTF-8 decoding. It releases incomplete uploads on abort, stream
failure or process shutdown. Completed bodies leave the collector's ownership;
the serving lifetime retains ownership of the route's remaining work. Invalid
limits fail at construction. Oversized uploads remain owned while discarding bytes,
so shutdown also releases their sockets. The CLI uses this collector for `/crawl`, `/apply` and gated MCP bodies.

### CLI process ownership and opt-in run workers

`hypercrawl serve` owns one browser-session store shared by its HTTP request
servers or stdio server. Shutdown fences new requests and workers, releases
incomplete uploads, waits for admitted route work and MCP callbacks, then closes
browser sessions, the extension bridge, and both database pools. SIGINT, SIGTERM,
stdio EOF and startup failures use this lifetime. HTTP startup awaits listening
and reports bind failures through the same cleanup path.

Set `HYPERCRAWL_RUNS_ENABLED=1` to expose run tools and start the executor,
scheduler and webhook worker once per serving process. This requires both
`DATABASE_URL` and the RLS-constrained `APP_DATABASE_URL`, with reviewed migrations
and runtime seeding completed through the opt-in deployment flow. The CLI does
not create databases or change their provider. Without the flag, workers and run
tools remain inactive. Claimed jobs build fresh recovery/acquisition dependencies
inside their tenant context, using the same `buildAcquireRunner` as MCP tools.

Validation includes actual CLI subprocesses on loopback: signal shutdown,
stdio EOF, stalled bodies, authentication/configuration failure and occupied
HTTP-port cleanup. These tests do not navigate browsers or perform social actions.

### Serving under systemd with Xvfb

The GCP startup script installs Node 22 and launches the serving CLI through
`deploy/serve-xvfb.py`. The supervisor runs `xvfb-run` and forwards SIGINT or
SIGTERM to the Node process that owns the CLI. It keeps the virtual display and
browser children running while Node drains admitted work. Use `KillMode=mixed`
with this launcher; systemd removes the remaining children after exit or the
30-second stop deadline. Launching through `npx` or signalling the whole group
can interrupt browser operations before the drain completes.

The GCP unit reads optional `/etc/hypercrawl/hypercrawl.env` and
`~/hypercrawl-residential.env` files, in that order. Operators retain ownership of
these credential files. Startup does not provision or migrate a database, change
its provider, or enable run workers. Set `HYPERCRAWL_RUNS_ENABLED=1` in an
operator-owned environment file after the reviewed database setup and tenant
seed are complete; both `DATABASE_URL` and `APP_DATABASE_URL` must be configured.

Validate the launch contract with `python3 -m unittest discover -s deploy/tests`.
A Linux integration check should also run the supervisor with real `xvfb-run`
and confirm the display survives until the child finishes its signal handler.
These checks do not install a unit or restart a deployed service.

### Tenant context in delayed MCP callbacks

HTTP authentication captures the verified tenant when it constructs a request
server. The server restores that tenant around each SDK callback, including
callbacks that run after authentication returns. Saved-session and account
adapters, session-backed fetches and registry operations retain the same tenant
through their awaits. A caller's unrelated ambient context cannot replace the
HTTP server's captured tenant. Blank callback tenants fail before tool work.

`packages/mcp-server/src/request-tenant-callbacks.test.ts` exercises concurrent
session listings and delayed adapters through the MCP client/transport protocol.
It uses synthetic records and opens no browser or social account.

The root `.env.example` also names the optional vision CLI model, acquisition
event-ring limit and Luma cookie-header settings used by the MCP server.

### Pinned GCP startup source

The GCP startup script resolves one repository commit into a root-owned archive
in `/run`. Privileged Playwright OS dependency installation and installed unit
files use that archive. Runtime package installation runs as the service user,
and the checkout uses the same commit. An existing service stops before its
checkout changes. Startup rejects local source changes and removes its temporary
archive on exit.

Set `HYPERCRAWL_RELEASE_COMMIT` to a full commit ID in the root startup environment
or instance metadata to select an exact reviewed release. Without a pin, startup
resolves remote HEAD once. Root and the service user need read-only repository
access through SSH or a credential helper; token-bearing repository URLs are
rejected. Startup preserves the existing credential files and does not provision
or migrate a database. Exercise release preparation in disposable Linux as root
with `python3 -m unittest discover -s deploy/tests -p test_root_release.py`.

The MCP server declares `@hypercrawl/db` as a direct workspace dependency. Its
run-tool wiring imports the database tenant transaction boundary; clean installs
can now resolve that boundary through the package manifest and matching lockfile.

Webhook signing keys use the same database column restrictions as other stored
credentials. After migrations, rerun the RLS bootstrap to deny app-role reads of
`webhooks.secret`, including older explicit column grants. Tenant-scoped create
and list operations return public subscription fields; delivery workers read the
signing key through `hypercrawl_service`. The bootstrap command also documents
restricted runtime-login membership while keeping both shared roles `NOLOGIN`.

The bootstrap summary counts `hc_%` policies in the migrated `hypercrawl` schema.
With a container runtime available, run the regressions against disposable
PostgreSQL:

```sh
npm test -- packages/db/src/__tests__/webhooks-schema.test.ts packages/registry/src/webhooks.test.ts packages/registry/src/webhook-claims.test.ts
```

These tests cover credential grants, restricted-login subscription operations,
worker admission and the reported policy count.

The direct RLS bootstrap validates existing `hypercrawl_app` and
`hypercrawl_service` roles before granting table access. It rejects unexpected
login, administrative or replication privileges, app-role inheritance or RLS
bypass, missing service-role bypass, and upstream role memberships. A role with
unexpected attributes causes the command to fail; an operator must inspect and
repair that role before rerunning. The bootstrap preserves role attributes and
memberships, including restricted runtime logins granted the two shared roles.

Run `npm test -- packages/db/src/__tests__/bootstrap-roles.test.ts` with a container
runtime to check unsafe-role rejection and valid bootstrap reruns in PostgreSQL.

The `@hypercrawl/registry` package root exports `Scheduler` and `SchedulerOptions`,
along with the webhook URL guards, their result types, resolver type and
`UnsafeWebhookUrlError`. Consumers can import these contracts from the package
without depending on internal file paths. Run
`npm test -- packages/registry/src/public-exports.test.ts` to exercise scheduler
execution and safe/unsafe webhook destinations through the package-root API.

## Public-source transport foundation

The source-policy module supplies an anonymous HTTP GET helper for the planned prompt-to-data route. It rejects private or mixed DNS answers, pins the connection to a checked address and repeats validation for redirects. One deadline includes DNS, requests and redirect hops; caller cancellation settles pending work before a delayed lookup can start a request. Redirect responses close without downloading their bodies.

This part adds the helper and its tests. REST analysis wiring follows in separate changes. The helper uses Node HTTP; authenticated browser sessions and protected proxy routes keep their existing entrypoints. Local transport tests exercise loopback fixtures and injected DNS without contacting social sites or a production service.

## Browser cancellation

Browser captures accept an `AbortSignal`. HyperCrawl checks cancellation before opening a context, closes a context or backend page when the caller stops waiting, and closes a context that finishes opening after cancellation. Proxy feedback ignores caller cancellation, so a disconnected client does not mark a healthy IPRoyal or other configured exit as failed. `fetchRenderedDocument` also returns the final URL alongside captured HTML while `fetchRenderedHtml` keeps its string API.

## REST cancellation and capacity

The REST adapter creates a request-scoped abort signal and passes it to crawl, search, and acquire work. Request and response disconnects stop queued or in-flight work, while oversized bodies abort before dispatch. The reusable `AsyncSemaphore` removes cancelled waiters, bounds queue depth and wait time, and checks cancellation again after a permit grant so a released permit cannot start cancelled work.

## Reused browser profiles

CDP-attached profiles keep one browser context alive across captures. Stealth and the eval shim now register their init scripts once per context, so later captures and tabs do not hit duplicate property-definition errors. `auth push` reports the typed `secret_unavailable` condition when neither the encrypted store nor the legacy file has a session, preserving the documented recovery command.

## WebSocket bridge binding

The browser Collector bridge accepts an explicit bind host through `HYPERCRAWL_WS_HOST` and reports the address it actually bound. The CLI passes the configured host to the bridge instead of relying on a hardcoded address, so operators can keep the extension listener on loopback or place it behind an intentional network boundary.

The Collector extension (0.7.0 and later) reconnects to that bridge after a reboot without any Chrome activity. Chrome stops an idle extension worker and its retry timer, so the worker wakes every 30 seconds on a `chrome.alarms` alarm, and on Chrome startup and install, and opens a socket when none is open or connecting. A broker that starts after Chrome reports `connected: true` within about 30 seconds. Details: [packages/extension/README.md](packages/extension/README.md#local-bridge).

## Search result validation

REST and MCP searches reject a result set when a query has at least three
useful words and none appears in any title, snippet, or destination URL.
Queries with five useful words require two matches in at least one result, so
a booking page matching only “loveholidays” cannot satisfy a longer query.
Queries naming several device or model identifiers, such as M5 and 35B, also
require one identifier to appear in a result.
Both paths also enforce `site:` restrictions. Rejected results trigger the
existing provider or proxy retries; they are never returned as research evidence.
A REST search with failed providers and an empty answer from another provider
reports failure, because the providers have not agreed on an empty result.
Short or ambiguous queries are preserved because word overlap alone cannot
establish their relevance.

A throttled engine can answer a multi-word query with results for its first
word only: on 2026-10-13 Bing returned "Chris - Wikipedia" for "Chris Cairns
Skylight" from hypercrawl-vm. When two or more rows all match only the first
word, the whole answer is rejected and the error says
`first-word-only results, likely throttling this exit` instead of "off-topic",
so the cause is visible. When a metasearch answer mixes those rows with rows
that match later words, the first-word-only rows are dropped. A single row
that matches only the first word is still kept.

Run the regression checks with `npx vitest run packages/core/src/serp-relevance.test.ts
packages/mcp-server/src/rest-wiring.test.ts packages/mcp-server/src/site-tools.test.ts`.

The private SearXNG entrypoint reuses an already configured Serper key through
the official JSON engine. Direct IANA, Python and MDN controls passed, while
public CSE later returned an anti-abuse 429 and DuckDuckGo returned CAPTCHA.
Known failing engines remain excluded. The node has one upstream; Serper through
SearXNG shares the direct Serper fallback's vendor/quota. The entrypoint keeps
authentication in a header in memory, preserves global proxy settings and clears
the selected engine's proxy inheritance. Health observes real MCP/REST attempts
instead of issuing synthetic searches; `/config` liveness alone cannot claim
provider readiness. See `deploy/searxng/README.md` for validation and rollback.
An explicitly requested provider runs first; on failure, a configured private
SearXNG node runs next, before the remaining public browser engines.

For a reviewed source-only repair on an existing installation, back up and
replace only the entrypoint and restart SearXNG. Deploy TypeScript readiness
changes through HyperCrawl's pinned release path. Check actual result content
and selected provider through the caller's connection after deployment.

Prepare a private, schema-only MCP catalog for the current-profile Collector with `node --import tsx packages/bridge/src/cache-catalog.ts`. This discovers the live server's tools over the existing SSH connection and writes an owned mode-0600 file beside the Collector config; it never stores account/page data.

With a prepared catalog, the Collector also serves authenticated MCP at its loopback `/mcp` endpoint. Multiple chats can initialize and read approved LinkedIn pages without VM engines; generic tools acquire isolated remote sessions only when used. Existing `/page` reads remain available if the catalog is missing.

Collector cookie saves for X and other non-LinkedIn sites reuse an existing sign-in and do not consume the guided-login attempt budget. Repeated saves and switching between saved accounts therefore do not trigger an hourly login cooldown; profile locking and server-side session verification still apply. Guided login retains its separate attempt limit.

LinkedIn browser control uses the calling tenant’s saved server profile. Open `hypercrawl_browser_open` with a LinkedIn URL or `authDomain: "linkedin.com"`, then use the returned session ID for browser interactions and close it when finished. The profile retains its sticky exit and exclusive lock. LinkedIn page reads support individual posts, invitation-manager pages, and company admin views.

## Linear ticket guard for agents

The files under `.agents/hooks/`, with `.cursor/hooks.json`, `.claude/settings.json` and `.codex/hooks.json`, run a check before an AI agent opens a pull request in this repo. It applies only to the GitHub login listed in `.agents/hooks/linear-guard.json`; everyone else's sessions are unaffected. For that person, the PR description needs `Refs ENG-123` (or `Closes ENG-123`) on its own line. Where a Linear key is set up the issue is also looked up in Linear; elsewhere the line alone is enough. The files are copied from `teamnebula-ai/tmn-skills` (`hooks/install-linear-pr.py --vendor`): change them there, then copy again.
