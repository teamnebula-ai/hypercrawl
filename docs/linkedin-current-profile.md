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
   plugin wrapper. It runs against the checkout and its Node dependencies. To update the installed HyperCrawl plugin:

   ```sh
   bash deploy/gcp/install-collector-stdio.sh /absolute/path/to/installed/hypercrawl/plugin
   ```

   Set `HYPERCRAWL_COLLECTOR_CONFIG` to the configuration file, or use the default
   `~/.config/hypercrawl/collector.json`. Each chat connects to the authenticated
   loopback `/mcp` endpoint on the existing broker. Initialization, discovery and
   LinkedIn reads need no VM engine. Other tools acquire a separate SSH client only when used, preserving each
   chat's browser/auth session ownership; the two-client VM memory limit remains
   enforced. Each HTTP MCP session carries cancellation/progress through the
   standard SDK. Closing the stdio peer terminates its own HTTP and SSH sessions.
   The SSH adapter supports its established `local` tenant only and still
   passes the Collector credential through stdin, never command arguments.
6. Call `hypercrawl_linkedin_read` with `https://www.linkedin.com/feed/`. Confirm
   `authenticated: true`, `source: chrome-profile`, and the requested final URL.
   Make a second bounded read and confirm the normal Chrome tab remains signed in.

The broker owns port 9867. Other sites can still use Collector HTTPS login push.
For the older local CLI cookie-pull flow, stop the page broker for that operation
and restart it afterward; two bridge servers cannot own the same port.

A running browser, connected extension, and broker are required while reading.
This is a connection to that machine, not an unattended hosted session. A generic
hosted caller without this connection reports that Collector is required.

`tool-catalog.json` beside the config contains schemas discovered from the real
server, not account data. Keep it mode 0600 and refresh it after deploying a
release that changes tools. Restart the broker after refreshing the catalog.
Remote actions are never automatically replayed after a connection failure.
If the existing remote idle policy closes an engine, the peer receives a notice
and can open a new browser session; its local LinkedIn connection remains usable.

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
broker, and tenant mismatches fail explicitly. They never fall back to an
anonymous browser, a cookie-seeded browser, an account-pool probe or another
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
