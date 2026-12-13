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

The root [`Dockerfile`](../Dockerfile) builds on the Playwright image, typechecks, emits
`packages/cli/dist/serve.mjs` and runs it as a non-root user. `tini` is PID 1 and
[`docker-entrypoint.sh`](docker-entrypoint.sh) starts Xvfb, then `exec`s Node, so
`docker stop` / Cloud Run's SIGTERM reaches Node and the request drain runs.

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
