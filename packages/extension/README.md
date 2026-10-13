# HyperCrawl Collector (Chrome MV3 extension)

Sends the login from your signed-in browser to HyperCrawl, so its crawls run signed in.

## Send a login to a HyperCrawl server

1. Sign in to the site in Chrome.
2. Open the Collector popup and press **Send this site's login**.

The popup reads the site's cookies (the domain, its subdomains, and parent-domain
cookies Chrome sends to the page) and posts them to `<server>/v1/sessions` with your
API key. Set the server URL and key once under the button. The URL must be https,
except `http://localhost`. See "Signed-in crawls" in the repo README for the key's
tenant and what the server refuses.

## Local bridge

Connects to a HyperCrawl bridge at `ws://localhost:9867` as a client. When the HyperCrawl server (or CLI) sends a `cookies.pull` request for a domain, the Collector returns the matching cookies from `chrome.cookies.getAll({domain})`. The protocol is the same symmetric WebSocket RPC implemented by `@hypercrawl/bridge`.

## Load it (Chrome / Chromium)

1. Start the bridge:
       npx tsx packages/cli/src/index.ts serve
   (or `npx tsx packages/cli/src/index.ts cookies sync <domain>` for a one-shot.)
2. Visit `chrome://extensions` in Chrome.
3. Toggle **Developer mode** (top-right).
4. Click **Load unpacked** and select this `packages/extension` directory.
5. Click the puzzle-piece icon, pin "HyperCrawl Collector", and open it to verify the status indicator says "Connected to bridge".

## Allowlist

Open the popup, enter one domain per line, click Save. The Collector refuses
`cookies.pull` requests for any domain not explicitly listed. An empty or missing
allowlist blocks all cookie pulls, including on first install. Existing listed
domains continue to work. This governs the local bridge; **Send this site's
login** remains an explicit action for the displayed site and configured server.

## Teammate onboarding and first use

Install once in the browser profile the teammate actually uses for work. Review
Chrome's cookie/site permissions before loading the extension. Do not enable it
in incognito or export the browser profile. For a hosted server, use the popup's
HTTPS push: the server's localhost bridge cannot reach a teammate's laptop.
Obtain a key for the same tenant used by the subsequent crawl, with `sessions`
permission when scopes are configured. Enter the key directly into the popup;
keep keys and cookies out of chat, terminal output, and onboarding documents.

Sign into each agreed work site, check the displayed site and destination, and
press **Send this site's login**. Verify the saved domain/count/time through
`hypercrawl_auth_list`, then make one bounded authenticated read. A saved session
does not prove the site accepted it. If login is blocked or expired, reconnect;
do not call onboarding complete. Public crawling does not need any login capture.

## Verify

The popup should say **Connected to bridge** for local use. After authorizing a
domain, use `hypercrawl_auth_save` through that local server and check the returned
domain/count, then `hypercrawl_auth_list`. These return metadata, not cookie
values. Do not use a raw cookie dump as the onboarding check.
