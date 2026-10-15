# Private SearXNG for HyperCrawl search

HyperCrawl's `/v1/search` and the `hypercrawl_search` MCP tool escalate across
public engines (DuckDuckGo, Bing, Brave). The private node activates SearXNG's
public Google CSE engine on direct egress. CSE scrapes the public Custom Search
surface and requires no API key; it is separate from the paid Serper provider.
The configured proxy pool returned CSE rate-limit errors, while direct egress
returned relevant official results for IANA, Python and MDN controls.

The installed Bing engine returned unrelated rows for the scoped controls, and
DuckDuckGo Web repeatedly failed parsing. They are excluded from this node's
active engine list because they added unreliable candidates. This leaves one
validated upstream inside SearXNG; CSE can still rate-limit or fail. HyperCrawl's
independent provider fallback, including Serper when configured, is unchanged.
HyperCrawl tries this node first when `HYPERCRAWL_SEARXNG_URL` is set, or after a
requested public provider fails. Its scope and relevance filters still apply.
No readiness or suspended-engine checks are relaxed.

The configured web engine explicitly enables `language_support`, which the
installed SearXNG engine registry requires when loading its language traits.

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

## Verify

```bash
curl -s 'http://127.0.0.1:8888/search?q=coffee+site:instagram.com&format=json' | jq '.results | length'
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
initialization. CSE's `network: {proxies: {}}` explicitly clears that inherited
proxy setting for this engine. Other outgoing defaults and the existing proxy
configuration remain intact. Existing settings stay on disk; rerunning the
installer updates the entrypoint and restarts the service.

For a source-only repair on an already installed host, back up the current
entrypoint, install the reviewed `hypercrawl_searxng.py`, and restart only
`searxng.service`. Preserve the installed SearXNG source/venv, settings, unit and
environment files. Verify direct SearXNG results and the actual HyperCrawl
provider before accepting the release. Roll back the entrypoint and restart
the same unit if the controls regress.

Test this wiring with `python3 -m unittest discover -s deploy/searxng -p 'test_*.py'`.
