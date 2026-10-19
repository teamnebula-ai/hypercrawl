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

These tools and routes fetch pages through that pipeline:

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

## Fingerprint rotation

Stealth is on by default. `HYPERCRAWL_STEALTH=0` turns it off for the Playwright browser.

For each new Playwright browser context, HyperCrawl picks one of five desktop profiles at random
(`packages/core/src/fingerprint.ts`): an Apple M2 Mac, an Intel Mac, and three Windows machines.
The profile sets:

- `navigator.platform`
- the WebGL vendor and renderer
- screen width and height
- CPU core count and device memory

Every profile uses the languages `en-US` and `en`.

HyperCrawl applies these on every context, whatever the profile (`packages/core/src/stealth.ts`):

- It hides `navigator.webdriver`, and adds a plugin list and a `chrome.runtime` stub.
- It adds noise to canvas and audio reads.
- It fixes color depth and touch points, and reports a default notification permission.
- It removes ICE servers from WebRTC so STUN cannot report the host IP.

These values do not vary:

- The User-Agent is Chrome 124 on macOS for every profile. The Windows profiles send a Mac
  User-Agent.
- The viewport is 1366x900 and the locale is `en-US`. HyperCrawl does not set a timezone.

The Puppeteer backend runs the logged-in platform captures. It uses `puppeteer-extra` stealth, not
the profile pool, so its contexts do not rotate. `HYPERCRAWL_STEALTH` does not change it.
HyperCrawl does not pin a profile to a pooled account.

**Why.** A browser that presents the same device on every context links all its sessions. A site
can tie separate crawls together through the GPU string alone. Sampling a profile per context
removes that link.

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
