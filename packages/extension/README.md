# HyperCrawl Collector (Chrome MV3 extension)

Reads LinkedIn through your current Chrome profile, and saves the open site's
login (LinkedIn included) to HyperCrawl in one tap.

## LinkedIn: keep the session in Chrome

1. Sign in directly at `https://www.linkedin.com` in your normal Chrome profile.
2. Open Collector, choose **Connect LinkedIn**, and approve Chrome's optional
   scripting permission. This lets the extension read page content. It does not
   export LinkedIn cookies.
3. Start the local Collector broker and use HyperCrawl through the configured
   connection. A hosted server must use the authenticated local connection;
   its own localhost bridge cannot reach this Chrome profile.

The broker runs with
`node --import tsx packages/bridge/src/collector-main.ts --config <PATH>`.
Its private configuration binds the installed extension ID and the intended
tenant, with a random bearer token for the local connection. See the bridge
configuration before connecting a hosted process; never put the token in a chat
or command argument.

LinkedIn reads use an existing tab with the requested URL when available.
Otherwise Collector opens an inactive tab in this profile and closes only the
tab it created. It permits feed, network, profile, company, and school pages;
messaging, settings, login/logout, edits, queries, and other routes are refused.
Each read checks the final URL and signed-in navigation. Login walls, unavailable
Chrome, lost permissions, timeouts, and disconnections fail without replaying
cookies in another browser. Choose **Disconnect LinkedIn** to stop page reads
and remove scripting permission.

The snapshot contains readable DOM and text, with form contents, scripts,
hidden elements, arbitrary attributes, and URL query parameters removed. It is
limited to 1 MiB. Page reads never send LinkedIn cookies, and `cookies.pull`
refuses LinkedIn even if it was previously allowlisted.

## LinkedIn: save the login to the hosted server

On linkedin.com the main button is **Save LinkedIn login**; **Connect LinkedIn**
(page reads, above) sits below it. Save needs a server URL and key under
**Settings**. One click sends every linkedin.com cookie (`li_at` required; `li_a`
for Sales Navigator, `JSESSIONID`, `bcookie` and the rest) plus Chrome's user
agent to `<server>/v1/sessions`. The server keeps them only in your tenant's
LinkedIn browser profile and checks that the feed loads signed in. LinkedIn is
never added to the local allowlist. `src/linkedin-save.js` is the only code that
reads LinkedIn cookies.

Chrome and the server then share one LinkedIn session, and LinkedIn may sign
both out. After a save, the worker watches Chrome's `li_at` and `li_a` and
re-sends the login when either changes, at most once every 10 minutes (a
`linkedin-refresh` alarm covers changes inside that window). If a server read
reports "LinkedIn signed this session out", open linkedin.com in Chrome, sign in
if needed, and press **Save LinkedIn login** again.

## Save a site's login (one tap)

1. Sign in to the site in Chrome.
2. Open the Collector popup. It shows the open tab's site and a button named
   for it, such as **Save x.com login**.
3. Press it.

Save reads the site's cookies (the domain, its subdomains, and parent-domain
cookies Chrome sends to the page) and then posts them to `<server>/v1/sessions`
with your API key. Settings must already have the server URL and key. If they
do not, Save fails with "Not paired" and sends nothing. The URL must be https,
except `http://localhost`. See "Signed-in crawls" in the repo README for the
key's tenant and what the server refuses.

The server checks that the site accepts the login. The popup then says
**Synced and verified**, or the reason it failed (not paired, wrong account or
API key, upload error, verify failed). Only a verified save adds the site to
the local bridge allowlist, so a HyperCrawl process on this machine can pull it
with `hypercrawl auth save <site>`.

Saves and scrapes run in the extension's background worker (`src/actions.js`), so you
can close the popup while one runs. Open it again on the same site within 10 minutes to
see the result. A save waits up to 2 minutes for the server. If the server could not be
reached, as during a deploy, it tries once more after 2 seconds. A scrape is never
repeated, because that could save the rows twice.

After each save or scrape the extension tells your server how it went
(`src/flow-log.js`): which flow, how long it took, the extension version, and a reason
from a fixed list when it failed. Saves add the site's name. Cookies, keys, page addresses
and rows are never included. Up to 50 reports wait in Chrome while the server cannot be
reached. `hypercrawl_metrics` shows them under `extension.attempts`.

The same post sends Chrome's user agent and the open tab's localStorage
  (top frame, the site's own https origin, at most 200 keys and 256 KB), so the
  server can sign in its own browser profile for that site and account and
  crawl as one steady device. The popup asks once for Chrome's scripting
  permission to read localStorage, only after you press Save. Decline it and the
  save still goes, without localStorage. It reads storage keys and values only,
  never the page's DOM or form fields.

**No settings needed when installed by the team installer.** When `prepare_collector.py`
(the `tmn-hypercrawl` skill) installs the Collector, it writes `hosted.json` next to the manifest
with the hosted server URL and the teammate's existing key, readable only by them. While the popup's
Settings are empty, the worker copies those in at install and on every browser start
(`src/hosted-defaults.js`), so Save goes to the hosted server with no setup screen. Settings the
person enters always win; a missing file, a non-https URL or no key changes nothing. `hosted.json`
is git-ignored and must never be committed.

A site with no cookies, or a server that refuses the push, fails with the reason
and changes nothing. The popup shows when the open site was last saved.

The popup adapts to the tab: on LinkedIn the button becomes **Save LinkedIn
login**, with **Connect LinkedIn** below it (see above), and on a non-web page it
is disabled.

## LinkedIn list extractor (for Scrape this page)

**Scrape this page** picks this extractor automatically when the tab is one of the
LinkedIn list pages below, and the generic one everywhere else.

`src/linkedin-extract.js` reads LinkedIn result lists for the **Scrape this page**
button: Sales Navigator people search (`/sales/search/people`), account search
(`/sales/search/company`), lead lists (`/sales/lists/people`), and LinkedIn people
search (`/search/results/people`). `isLinkedInListUrl` says whether a URL is one of
these. It runs in the tab's isolated world, through the signed-in Chrome page,
and never touches LinkedIn cookies.

Sales Navigator loads results as its results pane scrolls, so the extractor
scrolls that pane first. It stops when no new result appears for 1.5 seconds,
after 8 seconds, or at 100 rows, then puts the pane back where it was.

People rows carry `name`, `title`, `company`, `location`, `degree` and
`profileUrl`, plus `accountName` and `accountUrl` on Sales Navigator. Account
rows carry `name`, `accountUrl`, `industry`, `location` and `employees`. Profile
links keep only the canonical path: `https://www.linkedin.com/in/<slug>/` or
`https://www.linkedin.com/sales/lead/<id>`, with the search tokens after the
first comma removed. The saved page URL drops `sessionId` and tracking
parameters. LinkedIn people search changes its class names often, so after the
name it reads the visible lines in order: degree, headline, then location.

`src/linkedin-extract.test.ts` runs it in headless Chromium on hand-written
fixture pages with fake names, including a results pane that loads more leads
on scroll. No request reaches LinkedIn.

## Scrape this page

1. Set the hosted server URL and API key under **Settings**. Scraping saves only
   to that server; with no server set, the button shows an error and saves nothing.
2. Open a page with a list or table, then press **Scrape this page**.
3. The first time, approve Chrome's optional scripting permission. It is the
   same permission **Connect LinkedIn** uses, and **Disconnect LinkedIn** removes
   it again.

The popup answers `Saved N rows as dataset <id>, deleted <date and time>`. The
server deletes the dataset 72 hours after it is saved; until then an agent reads
it with `hypercrawl_runs` (`action: "dataset"`). The key needs the `datasets` scope when scopes
are configured.

The background worker injects a self-contained function (`src/page-extract.js`)
into the clicked tab's isolated world, only after the press. It reads a table
by its header row, or else the largest group of at least three sibling cards
with the same shape, skipping navigation, headers and footers. Each card gives
`title`, `url`, `text_1`... and `link_2`...; each table row gives one field per
column plus `<column>_url`. Links keep only origin and path. It skips scripts,
form fields, hidden and `aria-hidden` elements and editable regions, and never
reads cookies or storage. Only the rows, page URL and title are sent, at most
2,000 rows.

## Local bridge

Connects to a HyperCrawl bridge at `ws://127.0.0.1:9867` as a client. A `page.read`
request reads an approved LinkedIn URL after explicit connection consent.
For other allowlisted domains, `cookies.pull` returns matching cookies from
`chrome.cookies.getAll({domain})`. The protocol is the same symmetric WebSocket
RPC implemented by `@hypercrawl/bridge`.

Collector reaches the bridge on events only, never on a timer (0.9.0): when Chrome
starts, when the extension is installed or updated, and when you open the popup.
If the broker is not running at that moment, the popup says "Local HyperCrawl not
running"; start the broker and open the popup again. Saved logins do not need the
bridge at all: Save pushes them to the hosted server over HTTPS. Versions 0.7.0 to
0.8.x polled the bridge every 30 seconds with a `collector-reconnect` alarm; 0.9.0
clears that alarm on load. The `alarms` permission stays for the one-shot LinkedIn
login refresh.

## Load it (Chrome / Chromium)

1. Start the bridge:
       npx tsx packages/cli/src/index.ts serve
   (or `npx tsx packages/cli/src/index.ts cookies sync <domain>` for a one-shot.)
2. Visit `chrome://extensions` in Chrome.
3. Toggle **Developer mode** (top-right).
4. Click **Load unpacked** and select this `packages/extension` directory.
5. Click the puzzle-piece icon, pin "HyperCrawl Collector", and open it to verify the status line says "Local HyperCrawl connected".

## Allowlist

A verified Save adds the site here. To edit the list by hand, open
**Settings** in the popup, enter one domain per line, and click **Save list**. The Collector refuses
`cookies.pull` requests for any domain not explicitly listed. An empty or missing
allowlist blocks all cookie pulls, including on first install. Existing listed
domains continue to work, except LinkedIn, whose cookies are always blocked.
This governs cookie sharing over the local bridge.

## Teammate onboarding and first use

Install once in the browser profile the teammate actually uses for work. Review
Chrome's cookie/site permissions before loading the extension. Do not enable it
in incognito or export the browser profile. LinkedIn page reads need **Connect LinkedIn**
and the local Collector broker. For other sites on a hosted server, use the popup's
HTTPS push: the server's localhost bridge cannot reach a teammate's laptop.
Obtain a key for the same tenant used by the subsequent crawl, with `sessions`
permission when scopes are configured. Enter the key directly into the popup;
keep keys and cookies out of chat, terminal output, and onboarding documents.

For LinkedIn, sign in on the normal website, connect Collector, and make a bounded
authenticated page read. Confirm the original tab remains signed in. For other
agreed work sites, sign in, check the displayed site and destination, and
press the site's **Save** button. Verify the saved domain/count/time through
`hypercrawl_session` (`action: "list"`), then make one bounded authenticated read. A saved session
does not prove the site accepted it. If login is blocked or expired, reconnect;
do not call onboarding complete. Public crawling does not need any login capture.

## Verify

The popup should say **Local HyperCrawl connected** for local use. After authorizing a
domain, use `hypercrawl_session` with `action: "save"` through that local server and check
the returned domain/count, then `action: "list"`. These return metadata, not cookie
values. Do not use a raw cookie dump as the onboarding check.

`src/page-extract.test.ts` runs the scrape extractor in headless Chromium
(Playwright) on hand-written fixture pages.

For development, `npx vitest run packages/extension/src` exercises permissions,
cookie refusal, redirects, tab ownership, deadlines, and disconnects with mocked
Chrome APIs. `node packages/extension/scripts/check-snapshot.mjs` checks the DOM
sanitizer in a fresh offline test browser, including hidden content, forms,
dialog overlays, script data, and links containing tokens.

## Also use this login in the account pool

On a site with an account pool (X, Instagram, Facebook, TikTok), the popup shows **Also use this login in the account pool** under Save. When it is ticked, Save also sends `enrollPool: true` to the server, which enrolls the login as a pool account pinned to that site's residential exit (`HYPERCRAWL_NATIVE_PROXY_<HOST>` on the server). The option is off by default, and the exit, with its password, stays on the server. If the server has no exit for the site, Save still stores the login for crawls and reports why the enrollment was refused.
