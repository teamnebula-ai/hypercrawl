# Self-hosting HyperCrawl

HyperCrawl runs on any Linux host with Node 22+. This folder has a `systemd --user`
unit, a health check timer, a Dockerfile entry (repo root), an optional SearXNG installer
and the Collector launchers.

## systemd (user service)

1. Clone:

       git clone https://github.com/teamnebula-ai/hypercrawl-oss.git ~/hypercrawl
       cd ~/hypercrawl && npm ci && npx playwright install --with-deps chromium

2. Build the serve bundle the unit runs:

       npm run typecheck && npm run build:serve

3. Run the installer. On first run it seeds `~/.config/hypercrawl/env` from
   [`deploy/.env.example`](.env.example); edit it, then run the installer again:

       bash ~/hypercrawl/deploy/install.sh

4. Verify:

       systemctl --user status hypercrawl.service
       curl -sS http://127.0.0.1:9967/health

Logs: `journalctl --user -u hypercrawl.service -f`.

The unit sets a memory ceiling (`MemoryHigh` / `MemoryMax`) as a backstop behind the
in-process browser cap. Adjust it for your host size.

## Exposing it

The HTTP server binds `127.0.0.1:9967` by default. To serve remote agents, put a TLS
reverse proxy (Caddy, nginx) in front and configure auth: per-user API keys
(`DATABASE_URL`), MCP OAuth (`HYPERCRAWL_OAUTH_ENABLED=1` with `HYPERCRAWL_PUBLIC_URL` and
`HYPERCRAWL_OAUTH_SECRET`), or a shared `HYPERCRAWL_MCP_TOKEN`. The server refuses to
start the HTTP transport with none of these unless `HYPERCRAWL_AUTH_DISABLED=1`, which only
admits loopback callers. Behind a proxy, set `HYPERCRAWL_PUBLIC_URL` (or
`HYPERCRAWL_ALLOWED_HOSTS`) to the public host name: requests whose `Host` is not a
loopback name or on that list are refused with 421 (health probes excepted). The legacy
`POST /crawl` and `POST /apply` routes always require auth: `HYPERCRAWL_REST_TOKEN` or any
credential `/mcp` accepts.

The browser bridge (`ws://127.0.0.1:9867`) accepts only `chrome-extension://` origins
(pin ids with `HYPERCRAWL_EXTENSION_IDS`). Set `HYPERCRAWL_BRIDGE_TOKEN` to require a
pairing token, entered in the extension's Settings; Origin-less local tools need that
token or `HYPERCRAWL_BRIDGE_ALLOW_NO_ORIGIN=1`.

## Docker

The root [`Dockerfile`](../Dockerfile) is multi-stage:

| Stage | Contents |
| --- | --- |
| `build` | dev dependencies; `npm run typecheck && npm run build:serve` emits `packages/cli/dist/serve.mjs` |
| `prod-deps` | `npm ci --omit=dev` (the bundle inlines `@hypercrawl/*`; npm packages stay external) |
| `runtime` | `node:22-bookworm-slim` + production `node_modules` + the bundle + Chromium (only) and its system libraries via `playwright install --with-deps chromium` + Xvfb + tini, running as the non-root `hypercrawl` user (uid 10001) |

`tini` is PID 1 and [`docker-entrypoint.sh`](docker-entrypoint.sh) starts Xvfb, then `exec`s
Node, so `docker stop` / Cloud Run's SIGTERM reaches Node and the request drain runs. A Docker
`HEALTHCHECK` probes `GET /healthz` (liveness); point readiness probes at `GET /health`.
The Chromium build always matches the lockfile's Playwright, and Puppeteer reuses it.
Measured on arm64: 4.2 GB / 1.1 GB compressed (single-stage, Playwright base) -> 2.34 GB /
563 MB compressed (multi-stage), with the same health endpoints and SIGTERM drain.

## Running more than one replica

The MCP protocol layer is stateless: every `POST /mcp` builds its own protocol server
(`sessionIdGenerator: undefined`), so `initialize` on one replica and `tools/list` or
`tools/call` on another need no shared state. REST `/v1` is stateless too.

The one thing pinned to a process is a **live browser session** (`hypercrawl_browser_open`
returns a `sessionId` backed by a Chromium page in that replica). Two ways to run replicas:

1. **Shared session ownership (default with a database).** With `DATABASE_URL` set
   (`HYPERCRAWL_SESSION_STORE=auto`), each replica records the sessions it opens in
   `hypercrawl.mcp_session_owners`. A call naming a session that lands on another replica is
   forwarded to the owner over the internal network and the response is streamed back; the
   owner re-checks the caller's credential. Set on every replica:

       HYPERCRAWL_REPLICA_URL=http://<this replica's internal address>:8080
       HYPERCRAWL_REPLICA_SECRET=<same random value on all replicas>

   The secret lets the owner skip quota counting for a request the first replica already
   admitted. Replicas must reach each other's `HYPERCRAWL_REPLICA_URL`; forwarded requests keep
   the original `Host` header, so the host guard behaves as for direct traffic. Measured cost
   (`packages/cli/src/mcp-session-replicas.test.ts`, loopback): a call on the owning replica
   pays nothing (local sessions skip the store); a call landing on the other replica adds about
   0.4 ms p50 with the in-memory store and about 3.6 ms p50 / 4.7 ms p95 with Postgres (one
   lookup plus one internal hop). If the owner dies, its sessions die with it and callers get a
   clear "open a new session" error.

2. **Sticky routing (no database needed).** Pin each client to one replica at the load
   balancer (cookie or client-IP affinity, e.g. Cloud Run session affinity, nginx `ip_hash`,
   an ALB stickiness cookie). Without `DATABASE_URL` the session store is in memory, so a
   session only works on the replica that opened it, which is exactly what affinity
   guarantees. Affinity is best-effort on most platforms (scale-in and restarts move clients),
   so prefer option 1 for interactive browser work.

## Per-tenant quotas

All off by default (0 = unlimited). Exceeding a limit answers **HTTP 429 with `Retry-After`**
on `/mcp` (JSON-RPC error code -32029), `/v1/*` and the legacy `/crawl` and `/apply`; over stdio
the refused tool call returns a tool error with the same `quota_exceeded` body.

| Variable | Limit |
| --- | --- |
| `HYPERCRAWL_QUOTA_REQUESTS_PER_MINUTE` / `HYPERCRAWL_QUOTA_BURST` | token bucket per tenant; every MCP POST, `/v1` request and stdio tool call takes one token |
| `HYPERCRAWL_QUOTA_BROWSER_CONTEXTS` | concurrent browser contexts per tenant **per replica**: interactive sessions fail fast; rendered fetches wait up to `HYPERCRAWL_QUOTA_CONTEXT_WAIT_MS` for a slot |
| `HYPERCRAWL_QUOTA_USD_PER_DAY` | spend per UTC day: acquire spend (`hypercrawl.tenant_spend_daily`) plus the cost of async runs that finished today. Spend-capable calls are refused once it is reached, and each acquire's `maxUsd` is clamped to what is left |

With `DATABASE_URL` (`HYPERCRAWL_QUOTA_STORE=auto`) the request bucket and daily spend live in
Postgres, so limits hold across replicas; without it they are per process. Per-tenant overrides:
`HYPERCRAWL_QUOTA_OVERRIDES='{"acme":{"requestsPerMinute":600,"usdPerDay":25}}'`, or a row
(written with the service role) that takes precedence and is re-read every 30 s:

    INSERT INTO hypercrawl.tenant_quotas (tenant_id, requests_per_minute, burst, max_browser_contexts, usd_per_day)
    VALUES ('acme', 600, 1200, 8, 25)
    ON CONFLICT (tenant_id) DO UPDATE SET requests_per_minute = excluded.requests_per_minute,
      burst = excluded.burst, max_browser_contexts = excluded.max_browser_contexts,
      usd_per_day = excluded.usd_per_day, updated_at = now();

A NULL column falls back to the environment value. If the quota store is unreachable,
requests are admitted (fail open, logged once a minute); the per-acquire `maxUsd` cap still
bounds every call.

## Database

Postgres backs API keys, encrypted sessions, the account pool, runs, schedules and change
tracking. Without `DATABASE_URL` those features stay off and the rest still works.

[`deploy/db/provision-db.sh`](db/provision-db.sh) creates the least-privilege roles for a
local Postgres. It runs only with `HYPERCRAWL_PROVISION_DATABASE=1`. Apply migrations and
row-level security with the scripts in [`packages/db`](../packages/db).

## Headful browsers (Xvfb)

Most jobs run headless. A job that asks for a real window needs an X display:

       sudo apt-get install -y xvfb xauth
       # ExecStart=/usr/bin/python3 <repo>/deploy/serve-xvfb.py /usr/bin/node packages/cli/dist/serve.mjs serve --transport http

Use `deploy/serve-xvfb.py` with `KillMode=mixed` so stop signals reach Node while Xvfb
stays up during drain. When running rootless or in a container, also set
`HYPERCRAWL_BROWSER_NOSANDBOX=1`.

## Search (SearXNG)

[`deploy/searxng`](searxng) installs a private SearXNG node. Point
`HYPERCRAWL_SEARXNG_URL` at it to make it the first search engine.

## Signed-in pages on a server

Install Chrome and the [Collector extension](../packages/extension/README.md) on the server,
sign in to the sites you need, and keep that browser running. The bridge port `9867` is
loopback by default; agents reach it through `hypercrawl_cookie_sync` over HTTP MCP.

[`deploy/collector`](collector) holds the launchers that connect a local Collector to a
remote HyperCrawl over SSH. Set `HYPERCRAWL_REMOTE_SSH_HOST` to the SSH alias of your server.

## Smoke test

    BASE_URL=https://your-host AUTH='Authorization: Bearer hc_…' ./scripts/post-deploy-smoke.sh
