# Workflows and operations

## Browser automation and forms

The DOM loop uses [loop.ts](../packages/agent/src/loop.ts), a page driver and [guard.ts](../packages/agent/src/guard.ts) to execute permitted tools under step/budget limits. Choose the DOM driver for pages with readable interactive structure. Set-of-marks associates visual targets with labels; vision uses screenshots and computer-use actions when the page needs visual interpretation. See [SoM orchestration](../packages/agent/src/som-rung-real.ts) and [vision loop](../packages/agent/src/vision-loop.ts).

Persistent browser MCP sessions retain one context across open, read, click/type and close operations. Obtain element references from a current page read. Session ownership and cleanup follow the server's request/tenant boundaries; close contexts when the task finishes. Browser backend options support Playwright and Puppeteer when their browser binaries exist.

[Application execution](../packages/agent/src/execute-application.ts) defaults to a dry run: it fills supplied profile fields and returns review information. `confirm: true` selects submission. A model's judgment cannot supply user authorization for that action.

## Site crawling and platforms

[Traversal](../packages/core/src/traverse.ts) discovers URLs under page/depth and origin/path constraints. The [site tools](../packages/mcp-server/src/site-tools.ts) support markdown or data intent. Data mode uses acquisition with aggregate budgets across pages. Per-page failures remain visible in the result.

For comparisons, supply `previousHashes`, or use database-backed `track` with a stream name. The result distinguishes new, changed and unchanged pages and reports removed URLs. Retain the hash map or stream identity between runs; the first baseline cannot establish earlier changes.

The [platform registry](../packages/platforms/src/registry.ts) resolves capabilities such as profile, posts, search and followers. Consult each provider's declared capabilities before calling it. A matching LinkedIn specialist can use Apify when configured; native social/browser paths depend on proxy and authenticated account capture. Provider configuration determines which route can run.

Authenticated crawling can load saved browser state from the session store. The Collector bridge captures a browser session only when its connection is available. Published stdio omits that bridge, while `hypercrawl serve` injects it. Supported import operations offer another path for supplying authorized session state. Check the entrypoint's auth handlers before selecting capture or import.

The [account pool](../packages/platforms/src/pool.ts) tracks account health, cooldown and pinned proxy information. Configure the native/residential proxy variables in [.env.example](../.env.example) and verify the selected proxy on the serving host. Configuration alone cannot establish that IPRoyal accepted a CONNECT or that cookies belong to the intended account.

For a remote agent such as Hermes or an EngageMate consumer, use the configured MCP connection or the documented `/v1` REST contract. Validate identity and a bounded product operation through that consumer. Source wiring does not establish a working hosted login, complete account export or delivered EngageMate action.

## Deploy and diagnose

The [GCP guide](../deploy/gcp/README.md) describes GCE startup, Caddy, Firebase authentication and service configuration. The [startup script](../deploy/gcp/vm-startup.sh) installs Node 22 and pins a release commit. An operator must verify the serving revision after an authorized rollout.

Follow the reviewed update procedure: use a trusted clean checkout, set the release commit and startup-script metadata, then invoke the startup runner. Startup stops the service before dependency/browser installation; a failed install can leave it stopped. Database provisioning and migrations use their separate opt-in procedure. Preserve proxy and database credential files during an update.

For another host, follow the [root setup guidance](../README.md), install the selected browser and provide only the capabilities that host needs. Read [DOM provider resolution](../packages/agent/src/provider.ts) and [MCP vision routing](../packages/mcp-server/src/index.ts) when diagnosing a model fallback. Keep Anthropic API credentials and CLI login credentials in the formats their consumers expect.

To diagnose a failed crawl, inspect its requested URL, identity, selected provider/proxy, attempt ledger and serving revision. Preserve the exact HTTP/proxy status before attributing a failure. An IPRoyal rejection needs evidence from that connection; do not infer its cause from a readiness response.

The serving process drains accepted work and disposes browser/bridge resources during shutdown. The [GCP stop contract](../deploy/gcp/README.md) explains the process wrapper. Keep liveness, readiness, authenticated data-path validation and scheduler/delivery receipts as separate checks.
