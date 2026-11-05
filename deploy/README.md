# HyperCrawl deploy

## Where it runs

HyperCrawl is a hosted service with two separate deployments. Both build from this repo, and
merging to `main` updates neither.

| Deployment | Used by | Notes |
|---|---|---|
| GCP VM `hypercrawl-vm` (project `hypercrawl-neb`), public at `https://mcp.hypercrawl.teamnebula.ai/mcp` | Grok bots, Claude Code | Holds saved browser logins. Update steps are below. |
| Cloud Run service `hypercrawl` (project `teamnebula-ai`) | HyperScale, NEBOS | `/tmp` is held in memory, so it runs the browser temp sweep with a 1-hour limit. See `deploy/cloudrun-upgrade.md`. |

`hypercrawl.teamnebula.ai` without the `mcp.` prefix redirects to the marketing site. Never use
it as an MCP address.

## Prerequisites
- Ubuntu 22.04+, a user with `systemctl --user` available
- Node 22+, git, build tools for `better-sqlite3` (`build-essential` + `python3`)
- Allow lingering services so the `--user` unit runs without an active SSH session:
      sudo loginctl enable-linger $USER

## Install
1. Clone:
       git clone https://github.com/teamnebula-ai/hypercrawl.git ~/hypercrawl
2. Edit `~/.config/hypercrawl/env` (auto-seeded on first install) — set `ANTHROPIC_API_KEY` and any host overrides.
3. Run the installer:
       bash ~/hypercrawl/deploy/install.sh
4. Verify:
       systemctl --user status hypercrawl.service
       curl -sS -X POST http://127.0.0.1:9967/mcp \
         -H 'content-type: application/json' \
         -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -c 500

## Wiring openclaw / agents
Expose HyperCrawl to openclaw by pointing an MCP client at `http://<tailscale-ip>:9967/mcp`. The MCP tools listed in [`docs/USAGE.md`](../docs/USAGE.md) become callable. Loopback-only by default; set `HYPERCRAWL_HTTP_HOST=0.0.0.0` (in the env file) to listen on the Tailscale interface.

## Cookies on neb-server
For server-side authenticated scraping, install Chrome + the Collector extension on the server, log in to target accounts (LinkedIn first), and keep that browser running. Same load-unpacked steps as the local dev flow — see `../packages/extension/README.md`. The bridge port `9867` is loopback by default; agent cookie-pull calls come in via `hypercrawl_cookie_sync` over HTTP MCP and are forwarded to the local bridge.

## Headful on the server (xvfb / virtual display)
Most jobs run headless and need nothing extra. A job that requests a real (non-headless) window — `headless: false` on the `crawl` / `data` / `extract` tools, or `backend: "puppeteer"` with `headless: false` — needs an X display, which a headless server doesn't have. Give it a virtual one with Xvfb:

       sudo apt-get install -y xvfb xauth
       # run the service under a virtual display so headful Chromium has somewhere to draw:
       #   ExecStart=/usr/bin/python3 <repo>/deploy/serve-xvfb.py /usr/bin/node packages/cli/dist/serve.mjs serve --transport http

Use `deploy/serve-xvfb.py` with `KillMode=mixed` so stop signals reach the serving Node process while Xvfb remains available during drain. The GCP startup unit uses this launcher; a plain `xvfb-run` wrapper becomes systemd's main process and does not forward its stop signal to Node. When running rootless/containerized, also set `HYPERCRAWL_BROWSER_NOSANDBOX=1` so Chromium launches with `--no-sandbox --disable-dev-shm-usage`.

## Update the VM

The VM checkout pulls from a local release mirror, not GitHub, and the mirror's `main` can differ
from GitHub's. The service runs the built bundle `packages/cli/dist/serve.mjs`, so restarting
without building runs old code.

1. On your machine, bundle the commit and copy it over:
       git bundle create release.bundle refs/remotes/origin/main ^<commit-on-the-vm>
       gcloud compute scp release.bundle hypercrawl-vm:/tmp/release.bundle --zone us-central1-a --project hypercrawl-neb --tunnel-through-iap
2. On the VM, add it to the mirror as a new ref. This overwrites nothing:
       sudo git -C /var/tmp/hypercrawl-release-source.git fetch /tmp/release.bundle refs/remotes/origin/main:refs/deploy/<name>
3. As the `hypercrawl` user, in the checkout, keep a rollback copy and build:
       cp packages/cli/dist/serve.mjs packages/cli/dist/serve.mjs.prev-<old-commit>
       git fetch origin refs/deploy/<name>
       git checkout --detach <sha>
       npm run -s build:serve
4. Restart and check it:
       sudo systemctl restart hypercrawl.service
       curl -sS http://127.0.0.1:9967/health

To roll back, restore the `.prev-` bundle, check out the old commit and restart.

## Logs
       sudo journalctl -u hypercrawl.service -f
