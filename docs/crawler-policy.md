# HyperCrawl crawler policy

This document describes what HyperCrawl does today when it fetches other people's sites. Each
section names the code that does it. When that code changes, update this file in the same pull
request.

Customers decide what to crawl. They must have the right to collect the data they target.
HyperCrawl does not check that right for them.

## Pacing

HyperCrawl spaces the requests it sends to each host. `buildServerDeps`
(`packages/mcp-server/src/deps.ts`) builds one `HostThrottle` (`packages/core/src/throttle.ts`)
for the server process.

### How long HyperCrawl waits

Each host gets the longer of two delays:

- **HyperCrawl's delay.** `HYPERCRAWL_CRAWL_DELAY_MS` sets it. The server default is 250 ms.
  HyperCrawl adds random jitter of up to a quarter of that delay, or up to
  `HYPERCRAWL_CRAWL_JITTER_MS` when it is set.
- **The site's `Crawl-delay`.** HyperCrawl reads `/robots.txt` and takes the `Crawl-delay` from the
  group for the `hypercrawl` user agent. With no `hypercrawl` group, it uses the `*` group. A
  `hypercrawl` group without a `Crawl-delay` line means no site delay. HyperCrawl does not borrow
  the `*` value in that case, which matches how it groups `Disallow` rules.

HyperCrawl caps a site's `Crawl-delay` at 60 seconds. For a larger value it waits 60 seconds
between requests and logs:

```
[hypercrawl] robots.txt for <origin> asks for Crawl-delay <n>s; pacing at the 60s cap instead
```

`HYPERCRAWL_CRAWL_DELAY_MS=0` turns off HyperCrawl's delay. The site's `Crawl-delay` still
applies. No setting turns that off.

A site that asks for a long delay makes every crawl of it slow. At the 60-second cap, a 10-page
crawl of one host takes at least nine minutes.

### How HyperCrawl reads Crawl-delay

`RobotsDelayCache` (`packages/core/src/robots-delay.ts`) fetches `/robots.txt` once per origin and
reuses the answer for one hour. Concurrent requests for one origin share a single fetch.

- The request is a plain HTTP GET with a 5-second timeout. HyperCrawl parses the first 500 KiB.
- The GET leaves through the exit a page fetch would use: `HYPERCRAWL_PROXY`, or the next member of
  the `HYPERCRAWL_PROXIES` pool. It goes direct only when no proxy is configured. When a pool is
  configured but has no usable exit, HyperCrawl skips the lookup and applies no site delay.
- A robots.txt that is missing, unreachable, not a 2xx response, or unparseable means no site
  delay. HyperCrawl caches that answer for the hour too.

### Which requests wait

Every request the server's fetch pipeline sends waits on the throttle. That pipeline is
`fetchWithEscalation` (`packages/core/src/escalate.ts`), and each of its steps waits:

1. The specialist step, only for a domain a platform provider handles.
2. The direct fetch.
3. The CAPTCHA reload.
4. The residential proxy retry.
5. The managed unblocker.

These tools and routes fetch pages through that pipeline. The names below are the
single-purpose tools; the default MCP verbs route to them (for example `hypercrawl_read` to
`hypercrawl_crawl`, `hypercrawl_data action=acquire` to `hypercrawl_acquire`, `hypercrawl_find`
to `hypercrawl_search` and `hypercrawl_map`, `hypercrawl_act` to `hypercrawl_browser_*`), so the
same rules apply to a verb call as to the tool it routes to.

- `hypercrawl_crawl`, `hypercrawl_data`, `hypercrawl_extract`, `hypercrawl_generate`
- `hypercrawl_analyze` and `hypercrawl_quality`
- `hypercrawl_map` and `hypercrawl_crawl_site`, including their robots.txt and sitemap requests
- The page fetches inside `hypercrawl_acquire`
- `hypercrawl_search` with an HTML search engine, and the result pages it scrapes
- The REST routes `/v1/crawl`, `/v1/acquire`, and `/v1/search`

These requests do not wait on the throttle:

- `hypercrawl_browser_*`, `hypercrawl_agent`, and `hypercrawl_apply`. They drive a browser page
  directly.
- The agent, vision, and set-of-marks steps inside `hypercrawl_acquire`, for the same reason.
- `hypercrawl_search` with a JSON provider such as SearXNG. It calls the provider with a plain
  `fetch`.
- The CLI's `POST /crawl` and `POST /apply` routes. They call the browser fetch without the
  pipeline.

## robots.txt Disallow

**Most of HyperCrawl ignores `Disallow`.**

Two tools can honor it: `hypercrawl_map` and `hypercrawl_crawl_site`. They do so only when the
caller passes `respectRobots: true`. The default is `false` (`packages/mcp-server/src/site-tools.ts`).

With `respectRobots: true`:

- HyperCrawl drops links found on pages and sitemap URLs that `Disallow` covers for the
  `hypercrawl` user agent.
- HyperCrawl does not check the seed URL. The crawl fetches the page the caller named even when a
  `Disallow` rule covers it.

Every other tool and route fetches pages without reading `Disallow`. That includes
`hypercrawl_crawl`, `hypercrawl_acquire`, `hypercrawl_search`, `hypercrawl_extract`,
`hypercrawl_data`, `hypercrawl_generate`, `hypercrawl_analyze`, `hypercrawl_quality`,
`hypercrawl_platform`, `hypercrawl_agent`, `hypercrawl_apply`, the `hypercrawl_browser_*` tools, and
the REST routes.

### A defect in `respectRobots`

`respectRobots` fetches robots.txt through the browser pipeline, not as plain text. We loaded a
robots.txt from a local server through that browser fetch and saw two problems:

- Chromium wraps the file in `<html>...<pre style="word-wrap: ...">`. The parser reads the first
  line up to the `word-wrap:` colon, so it drops the first `User-agent` line. The rules that follow
  land in an implicit `*` group, and the parser applies that group to every user agent without its
  own group. A file whose first group blocks one other crawler can block HyperCrawl from the whole
  site.
- `looksBlocked` reports the short rendered page as blocked. The robots.txt fetch can then go on to
  the residential proxy and the managed unblocker, which cost money.

This pull request does not change `Disallow` behavior. See the open questions.

## CAPTCHA solving

### When it runs

HyperCrawl solves a CAPTCHA only inside the fetch pipeline, and only when all of these hold:

- `HYPERCRAWL_CAPTCHA_API_KEY` is set. Without it the step does not exist.
- The direct fetch returned a page that looks blocked.
- `detectCaptcha` (`packages/core/src/captcha.ts`) found a CAPTCHA widget on that page.

The step runs after the direct fetch and before the residential proxy retry and the managed
unblocker. It reloads the page in a new browser with solving turned on. With a rotating proxy pool,
that reload can leave from a different exit than the direct fetch did.

### What it solves

HyperCrawl solves reCAPTCHA v2, reCAPTCHA v3, hCaptcha, and Cloudflare Turnstile through CapSolver.
It sends CapSolver the page URL and the widget's sitekey. CapSolver solves the challenge on its own
infrastructure. HyperCrawl calls CapSolver only when it finds a sitekey.

HyperCrawl writes the returned token into the widget's response field, submits the form, and waits
for the challenge to clear.

HyperCrawl does not solve image CAPTCHAs, GeeTest, Arkose, AWS WAF challenges, DataDome, or
PerimeterX. The pipeline treats those pages as blocked and moves on to the next step.

The DOM agent has a separate `solve_captcha` tool. A `hypercrawl_agent` caller can leave
`solve_captcha` out of `allowActions` to refuse it. The agent step inside `hypercrawl_acquire`
allows it.

### What it is for

CAPTCHA solving gets HyperCrawl past bot checks on pages that are open to the public. It is not for
logins, paywalls, or access controls that the customer has no right to pass. HyperCrawl does not
tell these cases apart. The customer is responsible for targeting pages they have the right to
collect.

### Cost and budget

CapSolver charges for each solve. HyperCrawl does not record that cost:

- The solver returns a token and no cost.
- The acquire ladder counts the steps that run the fetch pipeline at $0
  (`packages/mcp-server/src/rung-runners.ts`). The same holds for residential proxy retries and
  unblocker calls.
- `maxUsd` on `hypercrawl_acquire`, and on `hypercrawl_crawl_site` with `intent: "data"`, checks
  spend between acquire steps (`packages/core/src/acquire.ts`). It cannot stop a CAPTCHA solve, a residential retry, or an
  unblocker call. `/v1/acquire` takes no budget.

### Opting out

The only switch is the process environment. Unset `HYPERCRAWL_CAPTCHA_API_KEY` and the step goes
away for every caller. No request argument, header, API key scope, or tenant setting turns it off.

## Browser identity and stealth

Stealth is on by default. `HYPERCRAWL_STEALTH=0` turns it off for the Playwright browser.

**Launch.** Headless Playwright runs the full Chromium build in new headless mode (channel
`chromium`) when it is installed, and falls back to `chromium-headless-shell` when it is not
(`HYPERCRAWL_HEADLESS_MODE=shell` forces the shell). With stealth on, the launch also passes
(`packages/core/src/stealth-launch.ts`):

- `--disable-blink-features=AutomationControlled`, so `navigator.webdriver` is a native `false`;
- `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`, so WebRTC cannot reach STUN
  outside the proxy;
- `--user-agent=<UA>` (the job's explicit UA, else the derived one), so service workers do not
  announce `HeadlessChrome` and agree with the page. A per-call `stealth: false` launches without
  any of these.

**Init scripts.** By default only three run (`packages/core/src/stealth.ts`): a `window.chrome`
stub where the build lacks one, a conditional `navigator.webdriver` guard, and the
`navigator.userAgentData` backstop for frames the CDP override does not reach. The guard does
nothing when the flag is already `false` (every browser HyperCrawl launches has the switch). It
covers browsers HyperCrawl did not launch and so could not give the switch: a browser attached
over CDP (`HYPERCRAWL_BROWSER_CDP`, e.g. the CLI's persistent browser, which Playwright launches
with `--enable-automation`) and a caller-injected `opts.browser`. There it replaces the getter on
`Navigator.prototype` (no own property on `navigator`) with one returning `false`; a detector that
reads that getter's source can still tell, and worker scopes are not covered. The older hand-rolled set (navigator getters for webdriver, plugins, languages,
platform, cores, memory and touch points, and wrappers around WebGL `getParameter`, canvas
`toDataURL`, `AnalyserNode`, `RTCPeerConnection` and `permissions.query`) is opt-in via
`HYPERCRAWL_STEALTH_PATCHES=legacy`. Detectors read each of those as a non-native function or an
own property on `navigator`; in the Phase 7 measurement they raised Pixelscan's flags from 3 to 11.

**Identity** (`packages/core/src/identity.ts`). Every context presents one `BrowserIdentity`:

- a device profile (GPU family, platform, screen, cores) drawn once from a seed, on the running
  browser's OS and CPU;
- a viewport derived from that screen minus the browser's own UI, and a device pixel ratio of 2
  on macOS and 1 elsewhere;
- a locale, `navigator.languages` and Accept-Language, and a timezone, taken from the identity's
  geo through built-in city, region and country tables (no network lookup).

These are native context options (`locale`, `timezoneId`, `viewport`, `screen`,
`deviceScaleFactor`, the Accept-Language header) and CDP overrides, not JS patches. A caller
passes `identity` on `FetchOptions`, `DrivablePageOptions` or `OpenPageSpec`. An explicit
`viewport` (the vision / Computer-Use loop, guided login's live view) keeps the identity's locale
and timezone but uses a pixel ratio of 1, so screenshots are in the same CSS pixels as clicks.

Every account path opens with `accountBrowserIdentity`, seeded from `tenant:platform:label`, so
each account keeps its own device in every session and accounts do not share one bundle: pool
captures (`account-capture.ts`), pinned Instagram browsers and their verification
(`account-browser.ts`), guided login (the session is minted in the identity it is later read
with), and site profiles including the LinkedIn server profile (`tenant:<domain>:<account>`). The
identity's geo is the account's stored `proxy_geo` (what its exit was filled with), else
`HYPERCRAWL_PROXY_HOME_GEO`, else none (`en-US`, host timezone). An account that had sessions
before this change presents its new identity from its next open (a one-time change of viewport,
screen, locale and timezone; the pinned UA of a site profile is kept). `probeAccount` takes no
account key and still uses the default identity; nothing in this repository calls it.

With no identity (anonymous crawls), a fixed host default is used: `en-US`, the host's timezone
(right for a direct exit), and one consistent device. Anonymous crawls therefore no longer rotate
the device per context.

The GPU, core count and canvas are the host's real values. HyperCrawl no longer claims a GPU or
core count the worker scope would contradict. The cost is that identities on one host share a
canvas and GPU hash. On a Linux server without a GPU that GPU is SwiftShader, and every page can
read it. Measured in the Playwright Linux image the Dockerfile uses (arm64 container, three runs
per setting): spoofing only the WebGL vendor and renderer on top of the minimal set passed
bot.sannysoft's renderer check but raised CreepJS's "stealth" score from 0% to 20%, because
workers still report SwiftShader. So the renderer is left native. A real GPU, or a spoof that also covers workers, is follow-up work.

Full Chromium costs more than the headless shell. On the same image, six contexts on a heavy page
used about 768 MB PSS against 527 MB, and an idle browser about 207 MB against 118 MB.
`HYPERCRAWL_HEADLESS_MODE=shell` trades the detection gains back for that memory.

The Puppeteer backend applies the same identity: timezone, Intl locale, languages, viewport and
screen, through CDP. It removes the `puppeteer-extra` evasions that the identity now sets
natively (`navigator.languages`, `navigator.hardwareConcurrency`, user-agent, WebGL vendor).

**What still shows.** These remain detectable:

- Pixelscan reports "CDP detected". Playwright and Puppeteer enable the Runtime domain on every
  page, and the egress guard adds `Runtime.enable` plus a binding on Puppeteer pages. Removing
  this needs a patched driver, which is out of scope here.
- On Playwright, `routeWebSocket` (the egress guard's WebSocket check) replaces `WebSocket` with a
  non-native class and exposes `__pwWebSocketBinding`, `__pwWebSocketDispatch` and
  `__playwright__binding__*`. On Puppeteer the guard's facade adds two random `__hc*` globals.
- Anonymous crawls use the host's timezone. On a server set to UTC behind an exit elsewhere,
  Pixelscan reports "Timezone spoofed". Accounts are not affected, since their timezone follows
  their exit geo. On the Linux image Pixelscan also reports "Masking detected" even with the
  timezone matched, for a reason not yet isolated (the x86_64 image could not be run here).
- Puppeteer's launch gets no `--user-agent` switch (its build can differ from the version the
  UA is derived from before launch), so its service-worker UA keeps `HeadlessChrome`.

**Geo-pinned exits** (`packages/core/src/proxy-geo.ts`). Any sticky exit template can carry
`{country}`, `{region}` and `{city}` wherever the provider expects them. `assignAccountExit` fills
them for every platform, from the caller's geo or `HYPERCRAWL_PROXY_HOME_GEO`
(`country[/region[/city]]`). `HYPERCRAWL_PROXY_GEO_CASE` sets how multi-word values are spelled.
A template that needs a part neither source gives is refused, never pinned with a literal
placeholder. HyperCrawl does not fall back from city to region to country, because that needs a
live probe through the exit.

The escalation ladder's `residentialGate` hook (`packages/core/src/escalate.ts`) is still not
wired by any caller. Every blocked direct fetch takes the residential rung (`reason: "no_gate"`).
This is the designed default, not a bug. A per-host memory ("direct first") remains P7.4 work.

The browser does not identify itself as HyperCrawl. The `hypercrawl` name appears in robots.txt
group matching, and in the User-Agent of the Reddit and Luma providers' plain HTTP requests.

## Follow-ups

- Record CAPTCHA, residential proxy, and unblocker costs, and count them toward `maxUsd`.
- Add a per-request or per-tenant way to turn off CAPTCHA solving.
- Fetch robots.txt for `respectRobots` as plain text, the way the `Crawl-delay` lookup does. This
  changes `Disallow` results, so it waits on the first open question.

## Open questions

1. **Disallow.** Should HyperCrawl honor `Disallow` by default, on every tool, including the seed
   URL? Today it honors it only with `respectRobots: true` on two tools, and never for the seed.
2. **Identity.** A site can write a robots.txt group for HyperCrawl only if it knows the name
   `hypercrawl`. The browser sends a Chrome User-Agent and never shows that name. Should HyperCrawl
   identify itself, and publish the token it answers to?
3. **CAPTCHA scope.** Should the CAPTCHA step skip pages behind a login form, or leave that to the
   customer as it does today?
4. **Crawl-delay override.** Should an operator be able to lower or skip a site's `Crawl-delay`,
   for example for a site the customer owns? Today nothing can.
