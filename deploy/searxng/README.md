# Private SearXNG for HyperCrawl search

HyperCrawl's `/v1/search` and the `hypercrawl_search` MCP tool escalate across
public engines (DuckDuckGo, Bing, Brave). The private node uses SearXNG's public
Google CSE, Bing and DuckDuckGo web engines. Google CSE scrapes the public Custom
Search surface and requires no API key; it is separate from the paid Serper
provider. It supplies an independent candidate pool when Bing ignores query
terms and DuckDuckGo returns a parsing error. The generic Google engine remains omitted:
the production egress is denied by Google upstream, so enabling it only adds a
permanent suspended-engine warning and delays the healthy rungs. HyperCrawl
tries this node first when `HYPERCRAWL_SEARXNG_URL` is set, or after a requested
public provider fails; its per-result relevance gate rejects off-topic fallback
rows. Upstream rate limits still apply.

Each configured web engine explicitly enables `language_support`, which the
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
initialization. Existing settings stay on disk; rerunning the installer updates
the entrypoint and restarts the service.

Test this wiring with `python3 -m unittest discover -s deploy/searxng -p 'test_*.py'`.
