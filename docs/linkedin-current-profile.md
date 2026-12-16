# LinkedIn through the current Chrome profile

LinkedIn reads use HyperCrawl Collector in the Chrome profile where the teammate
normally signs in. Cookies remain in that profile. HyperCrawl receives a sanitized
page snapshot over an authenticated local connection; it does not copy the login
into a hosted browser or change the browser's network configuration.

## Connect

1. Install or update the official Collector in the intended Chrome work profile.
2. Open `https://www.linkedin.com/` in that profile and sign in normally.
3. Open Collector and choose **Connect LinkedIn**. Chrome requests the optional
   scripting permission, which lets Collector read the approved page's DOM.
4. Prepare the private configuration file described below, discover the actual
   remote tool catalog once, then start the local Collector broker:

   ```sh
   node --import tsx packages/bridge/src/cache-catalog.ts /absolute/path/collector.json
   node --import tsx packages/bridge/src/collector-main.ts --config /absolute/path/collector.json
   ```

   The JSON contains `extensionId`, a random bearer `token` (at least 32 bytes of
   randomness), `tenant: "local"` matching the existing SSH MCP caller, and optional `port` (default
   9867). Keep the file mode 0600. Never put its token in a command argument,
   onboarding document, ticket, or chat. The broker accepts only the configured
   extension's WebSocket origin and authenticated HTTP requests on loopback.
5. Use `deploy/gcp/local-stdio.ts` as the MCP launcher through the installed
   plugin wrapper. Package its recovery logic and SDK into the marketplace source:

   ```sh
   bash deploy/gcp/install-collector-stdio.sh /absolute/path/to/hypercrawl/plugin-source
   ```

   Bump the source plugin version and install/update it with
   `codex plugin add hypercrawl@<marketplace>`. The resulting cache contains a
   standalone `scripts/local-stdio.mjs`; it needs Node.js 22+ but no checkout or
   node_modules. The wrapper discovers Node through PATH or common macOS install
   paths; `HYPERCRAWL_NODE` can select another executable. Replacing the plugin
   cache therefore retains session recovery. Never patch only a versioned cache.
   Set `HYPERCRAWL_COLLECTOR_CONFIG` to the configuration file, or use the default
   `~/.config/hypercrawl/collector.json`. Each chat connects to the authenticated
   loopback `/mcp` endpoint on the existing broker. Initialization, discovery and
   LinkedIn reads need no VM engine. Other tools acquire a separate SSH client only when used, preserving each
   chat's browser/auth session ownership; the two-client VM memory limit remains
   enforced. Each HTTP MCP session carries cancellation/progress through the
   standard SDK. Closing the stdio peer terminates its own HTTP and SSH sessions.
   The SSH adapter supports its established `local` tenant only and still
   passes the Collector credential through stdin, never command arguments.
   If the broker restarts or expires the HTTP session, the stdio adapter opens
   a fresh authenticated session. Discovery resumes automatically. Status, account
   list and platform reads check harmless metadata first, so their first call
   recovers without replaying a tool. Stateful tools retain a recovery notice;
   create a new browser session before using an earlier session handle. No tool
   is automatically replayed after dispatch. At startup, a refused loopback
   connection gets up to 20 seconds for the login-started broker to become ready;
   authentication and configuration errors still fail immediately.
6. Call `hypercrawl_linkedin_read` with `https://www.linkedin.com/feed/`. Confirm
   `authenticated: true`, `source: chrome-profile`, and the requested final URL.
   Make a second bounded read and confirm the normal Chrome tab remains signed in.

The broker owns port 9867. Other sites can still use Collector HTTPS login push.
For the older local CLI cookie-pull flow, stop the page broker for that operation
and restart it afterward; two bridge servers cannot own the same port.

A running browser, connected extension, and broker are required while reading.
This is a connection to that machine, not an unattended hosted session. Without
this connection, a hosted caller reads through the server's own LinkedIn profile
when one is set up (below). Otherwise it reports that a Collector or a server
sign-in is required.

`tool-catalog.json` beside the config contains schemas discovered from the real
server, not account data. Keep it mode 0600 and refresh it after deploying a
release that changes tools. Restart the broker after refreshing the catalog.
Remote actions are never automatically replayed after a connection failure.
If the existing remote idle policy closes an engine, the peer receives a notice
and can open a new browser session; its local LinkedIn connection remains usable.

## The Mac's own LinkedIn browser (no proxy)

The broker can also read LinkedIn through
[linkedin-mcp-server](https://github.com/stickerdaniel/linkedin-mcp-server) on the same
Mac. It keeps a signed-in browser profile in `~/.linkedin-mcp` and uses the Mac's own
connection, so these reads use no IPRoyal traffic.

Turn it on by adding this to the Collector's `collector.json`, then restart the broker:

```json
"linkedinMcp": { "command": "/Users/you/.local/bin/uvx", "dailyLimit": 80 }
```

`command` is the absolute path to [`uvx`](https://docs.astral.sh/uv/). `dailyLimit` is
optional (default 80, at most 200) and starts again when the broker restarts. Sign in once
with `uvx mcp-server-linkedin@4.23.3 --login`.

A read tries these in order:

1. Chrome, through the Collector (`source: "chrome-profile"`).
2. The Mac's LinkedIn browser, when Chrome cannot take the read and the page is a named
   profile or a company (`source: "local-browser"`).
3. The server profile over IPRoyal (`source: "vm-profile"`).

A page LinkedIn does not have ends the read; no other route retries it. Feeds, jobs,
schools, connections lists and member-ID profiles (`/in/AC…`) skip step 2. A
`local-browser` profile leaves `connectionsUrl` out when it did not see the link, so a
missing field does not mean the member hides the list.

`hypercrawl_search` uses LinkedIn's own search for a query with `site:linkedin.com/in` or
`site:linkedin.com/company` and plain words. Our SearXNG node goes first, then LinkedIn,
then the other engines. Results say `provider: "linkedin"`. A named `provider`, a `context`
hint or any other search operator keeps the web engines.

These reads use a real person's LinkedIn account. The broker runs one at a time, stops at
the daily limit, and waits 15 minutes after a sign-in or rate-limit answer. Only people
search, company search, profiles and companies are reachable. Messages and invitations are not.
The package version is pinned because a newer browser can lock older ones out of the profile.

### Reaching it from the hosted server

The hosted server cannot see the Mac by itself. It needs a tunnel from the Mac and three
settings on the server:

```sh
ssh -N -R 127.0.0.1:9870:127.0.0.1:9867 <server>
```

`HYPERCRAWL_COLLECTOR_URL=http://127.0.0.1:9870`, `HYPERCRAWL_COLLECTOR_TOKEN` (the token in
`collector.json`) and `HYPERCRAWL_COLLECTOR_TENANT=local`. Only that tenant's requests reach
the Mac. With the Mac off, the connection is refused at once and reads use the server profile.

## Three ways to connect LinkedIn

1. **Collector page reads** (above): reads run in your own Chrome. Nothing leaves Chrome.
2. **Save LinkedIn login** from the Collector (below): one click on linkedin.com puts
   your Chrome login into the hosted server's own LinkedIn profile.
3. **Guided login on the server** (below): you sign the server in as its own device.

## Save LinkedIn login from the Collector

On linkedin.com, the Collector popup's **Save LinkedIn login** button sends that
tab's linkedin.com cookies (`li_at` is required; `li_a` for Sales Navigator,
`JSESSIONID`, `bcookie` and the rest go too) and Chrome's user agent to
`POST /v1/sessions`. The server puts them only into the tenant's persistent
LinkedIn profile, never into the session table or the account pool. It opens
that profile through the tenant's sticky residential exit with Chrome's user
agent, loads `https://www.linkedin.com/feed/`, and keeps the login only when the
feed loads signed in. Otherwise it answers 422, removes the cookies it added,
and pins nothing. Every later server read uses the same exit and user agent.

**Risk:** Chrome and the server then share one LinkedIn session. LinkedIn has
ended copied sessions before, and it may sign both out. The single persistent
profile, the fixed exit and the matching user agent reduce that risk; they do
not remove it. If a read reports "LinkedIn signed this session out", open
linkedin.com in Chrome, sign in if needed, and press Save LinkedIn login again.
After the first save, the Collector re-sends the login (at most every 10 minutes)
when Chrome's `li_at` or `li_a` changes, so the server keeps the current session.

## Hosted server profile (works when the Mac is off)

The hosted server can also sign in to LinkedIn as its own device, with a
session separate from Chrome's.

1. Set `HYPERCRAWL_LINKEDIN_PROFILE_DIR` on the server to an absolute directory
   that only the service user can read, and configure a residential exit
   (`HYPERCRAWL_PROXIES` or `HYPERCRAWL_NATIVE_PROXY`). Without an exit the server
   refuses to open LinkedIn from its own IP.
2. Call `hypercrawl_session` with `action: "login_start"`, `platform: "linkedin"` (or
   `hypercrawl_auth_login_start` with the `auth` toolset). Open the
   returned `liveUrl` and sign in, including any code or check. The login
   reports `saved` once LinkedIn sets `li_at`. The session stays in the tenant's
   profile directory, and no cookie is exported or pooled.
3. Call `hypercrawl_linkedin_read`. When the Collector is not configured or not
   reachable for the tenant, the read opens that tenant's profile through the
   same exit and returns `source: "vm-profile"`.

Each tenant has its own hashed profile directory. One tenant can never read
through another tenant's profile. A profile serves one login or read at a time.
Further reads wait their turn, up to two minutes. Each read is bounded to one
minute and closes its browser afterward. A read that lands on a login, authwall
or checkpoint page fails with "LinkedIn signed this session out" and asks for a
new Save LinkedIn login (or guided login).
It never returns an empty page. A read also refuses to start when the exit
differs from the one the login used. Sign in again after changing proxy settings.
Reads open a visible window, like the login, so the server needs the display
it already uses for guided login (`xvfb-run` on the VM).

## Boundaries

Only HTTPS LinkedIn feed, My Network, profile, company and school pages, plus one
member's connections list (see "Connections lists" below), are
supported. Query strings, redirect parameters, login, logout, settings and
messaging pages are refused. The reader never accepts executable JavaScript or
click/type instructions. It prefers an already open exact page and otherwise
owns and closes only its temporary inactive tab. It serializes reads and limits
response size and duration. Form values, scripts, storage and cookies are absent
from snapshots.

LinkedIn authentication barriers, mismatched URLs, lost permissions, an unavailable
broker, and tenant mismatches fail explicitly. The only fallback is the tenant's
own server profile above, and only when the Collector is not configured or not
reachable (the Mac's own LinkedIn browser, when enabled, is tried before it). They never fall back to an anonymous browser, a cookie-seeded browser, an account-pool probe or another
network route. Legacy LinkedIn cookie capture/import/replay is refused even when
an old saved session remains in the database. Other websites retain their normal
supported authentication flow.

Disconnect LinkedIn in Collector to revoke page reads. Stopping the local broker
also makes requests fail closed. Expired or challenged sessions require normal
website sign-in in that same Chrome profile. This reduces the session changes
associated with cookie replay; it cannot guarantee LinkedIn will never expire a
session.

Chrome's [scripting API](https://developer.chrome.com/docs/extensions/reference/api/scripting)
requires permission plus site access. Collector requests its new permission
through an explicit user action, following Chrome's
[optional permission guidance](https://developer.chrome.com/docs/extensions/develop/concepts/declare-permissions).

## Connections lists

`hypercrawl_linkedin_read` also reads one member's connections list, the page behind
"500+ connections" on a 1st-degree profile:
`https://www.linkedin.com/search/results/people/?connectionOf=["<member id>"]`.
Only `connectionOf` (exactly one member), `network` (`F`, `S`, `O`), `page` (1-100) and
LinkedIn's own `origin` marker are accepted; keywords, tracking tokens and other filters
are refused. The open tab may carry parameters LinkedIn adds itself (such as `sid`) as
long as the member, network and page match. The result adds `people[]`: name, headline,
location, degree and a canonical `https://www.linkedin.com/in/<slug>/` profile URL, ten
per page. LinkedIn shows a member's connections only when they are your 1st-degree
connection and have not hidden their list.
