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
4. Start the local Collector broker with a private configuration file:

   ```sh
   node --import tsx packages/bridge/src/collector-main.ts --config /absolute/path/collector.json
   ```

   The JSON contains `extensionId`, a random bearer `token` (at least 32 bytes of
   randomness), `tenant: "local"` matching the existing SSH MCP caller, and optional `port` (default
   9867). Keep the file mode 0600. Never put its token in a command argument,
   onboarding document, ticket, or chat. The broker accepts only the configured
   extension's WebSocket origin and authenticated HTTP requests on loopback.
5. For the existing SSH MCP connection, set `HYPERCRAWL_COLLECTOR_CONFIG` to that
   file, or use `~/.config/hypercrawl/collector.json`. Restart the MCP connection.
   The existing SSH adapter supports its established `local` tenant only.
   The supported `deploy/gcp/remote-stdio.py` creates a loopback-only reverse SSH
   tunnel and passes its credential through stdin, then closes it on exit.
6. Call `hypercrawl_linkedin_read` with `https://www.linkedin.com/feed/`. Confirm
   `authenticated: true`, `source: chrome-profile`, and the requested final URL.
   Make a second bounded read and confirm the normal Chrome tab remains signed in.

The broker owns port 9867. Other sites can still use Collector HTTPS login push.
For the older local CLI cookie-pull flow, stop the page broker for that operation
and restart it afterward; two bridge servers cannot own the same port.

A running browser, connected extension, and broker are required while reading.
This is a connection to that machine, not an unattended hosted session. A generic
hosted caller without this connection reports that Collector is required.

## Boundaries

Only HTTPS LinkedIn feed, My Network, profile, company and school pages are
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
