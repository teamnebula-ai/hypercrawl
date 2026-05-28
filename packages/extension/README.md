# HyperCrawl Collector (Chrome MV3 extension)

Pulls cookies from your logged-in browser on demand for HyperCrawl.

## What it does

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
