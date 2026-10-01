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

Open the popup, enter one domain per line, click Save. When the allowlist is non-empty, the Collector refuses `cookies.pull` requests for any domain not on it. An empty allowlist allows all domains.

## Verify

With the extension loaded and the bridge running:
    npx tsx packages/cli/src/index.ts cookies sync github.com
should print JSON cookies for `github.com` from your live Chrome session.
