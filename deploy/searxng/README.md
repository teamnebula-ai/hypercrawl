# Private SearXNG for HyperCrawl search

HyperCrawl's `/v1/search` and `hypercrawl_search` MCP tool try this private node
before their remaining configured providers. When the service already has
`HYPERCRAWL_SERPER_API_KEY`, the entrypoint uses SearXNG's official `json_engine`
adapter to the existing Serper Google API. Authentication uses only the
`X-API-KEY` header in memory; the key is never placed in the URL or settings file.
GET requests use the same `https://google.serper.dev/search` endpoint as
HyperCrawl's direct Serper provider. The adapter maps `organic` rows to
`link`, `title` and `snippet` without a custom response parser.

This route is **paid Serper through SearXNG**, not a keyless or independent
upstream. A failed SearXNG request can still fall back to direct Serper, which
shares the same vendor and quota and may incur another request. No new key,
vendor or account is created. Keep existing API and caller limits in force.
Existing same-node topic recovery can also issue an extra paid managed query;
configured attempt/fallback budgets are unchanged, not an exact billing cap.
The engine uses direct egress with TLS verification and zero redirects; header
credentials cannot follow a vendor redirect. Configured HTTP/error retries are
disabled. The installed stock network client may still retry one remote
protocol disconnect, so a logical search is not a guaranteed single bill.

Without that existing key, the entrypoint retains public Google CSE on direct
egress. CSE needs no API key, but is best effort: initial official-domain controls
passed, then its public endpoint returned HTTP 200 with JSON error 429 and an
unusual-traffic message. An unexpired token and a transport fix did not solve
that IP anti-abuse refusal. Do not clear suspension state or repeatedly refresh
tokens to turn this failure green.

The installed Bing engine returned unrelated rows for the scoped controls, and
DuckDuckGo Web repeatedly failed parsing. They are excluded from this node's
active engine list because they added unreliable candidates. The official
DuckDuckGo HTML engine also returned CAPTCHA on both direct egress and one
existing proxy exit. The node therefore has one upstream, not artificial
redundancy from known failing engines. HyperCrawl's scope, relevance, fallback
and suspended-engine checks remain in force.

Readiness uses recent **real** SearXNG attempts from both MCP and REST, bound to
the configured node. Health polls check node configuration/liveness and never
run a search or generate a paid canary. A live node with no recent provider
traffic remains `unknown`; stale evidence expires. Cache hits and successful
fallbacks cannot manufacture fresh SearXNG success. `/config` contains metadata,
not engine headers, and proves liveness only.

## Install

Run on the HyperCrawl host (idempotent):

```bash
sudo bash deploy/searxng/install.sh
```

It installs SearXNG in a venv under `/opt/searxng` (no Docker, no Redis), writes
`/opt/searxng/settings.yml` (JSON format on, limiter off, a generated
`secret_key`), and starts `searxng.service` bound to **127.0.0.1:8888** with a
600M memory cap and a single worker. Prerequisite on Debian: `python3.11-venv`
(`apt install python3.11-venv`).

## Wire HyperCrawl to it

Add to the HyperCrawl env (e.g. `/etc/hypercrawl/env` or the residential env
file), then restart hypercrawl:

```
HYPERCRAWL_SEARXNG_URL=http://127.0.0.1:8888
```

## Verify (real searches may be billable)

```bash
curl -s 'http://127.0.0.1:8888/search?q=site:iana.org+reserved+domains&format=json' | jq '{results: [.results[] | {url,title,content,engines}], unresponsive_engines}'
```

## Notes

- **Loopback only.** No firewall change; it is never exposed publicly. The box's
  cloud firewall already default-denies everything but 22/80/443.
- **JSON format is off by default** in SearXNG; `settings.yml` turns it on. The
  search code asks for `&format=json`.
- **The limiter is off** because it needs Redis, which this lean install omits.
  That is safe for a loopback node only HyperCrawl calls.
- HyperCrawl fetches SearXNG with a plain HTTP request, not its
  browser-through-proxy path — the proxy cannot route loopback and a browser
  breaks the JSON. See `packages/mcp-server/src/rest-wiring.ts`.

The service reads `/etc/hypercrawl/hypercrawl.env` and the HyperCrawl service
user's `hypercrawl-residential.env`. The entrypoint selects the proxy pool from
`HYPERCRAWL_SEARXNG_PROXIES`, then `HYPERCRAWL_PROXIES`, then
`HYPERCRAWL_RESIDENTIAL_PROXY`. It applies credentials in memory before engine
initialization. The selected engine's `network: {proxies: {}}` explicitly clears
that inherited proxy setting for this engine. Other outgoing defaults and the
existing proxy configuration remain intact. Existing settings stay on disk.
Never dump effective engine settings or environment values: they contain the
in-memory header credential. Rerunning the installer updates dependencies and
the unit as well as the entrypoint; do not use it for a source-only repair.

For a source-only repair on an already installed host, back up the current
entrypoint, install the reviewed `hypercrawl_searxng.py`, and restart only
`searxng.service`. Preserve the installed SearXNG source/venv, settings, unit and
environment files. Verify direct SearXNG results and the actual HyperCrawl
provider before accepting the release. Activate reviewed passive-health
HyperCrawl source through its pinned release path **first**, while the prior CSE
entrypoint remains active; verify health cannot issue a search. Then replace the
SearXNG entrypoint and restart only `searxng.service`. Restarting SearXNG alone
does not activate TypeScript readiness changes.

Rollback reverses that dependency: restore the recorded CSE entrypoint and
restart/verify SearXNG **first**, then revert HyperCrawl source/pin if necessary.
If CSE restoration cannot be confirmed, keep passive-health HyperCrawl active;
restoring old synthetic probes against the paid engine would generate charges.
Preserve existing migrations, stored sessions and profile caches throughout.

Test this wiring with `python3 -m unittest discover -s deploy/searxng -p 'test_*.py'`.
