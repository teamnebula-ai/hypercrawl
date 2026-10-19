# HyperCrawl — neb-server deploy

## Prerequisites
- Ubuntu 22.04+ (neb-server is fine), user `ubuntu` with `systemctl --user` available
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
Expose HyperCrawl to openclaw by pointing an MCP client at `http://<tailscale-ip>:9967/mcp`. The 6 tools (`hypercrawl_status / crawl / tools / extract / generate / cookie_sync`) become callable. Loopback-only by default; set `HYPERCRAWL_HTTP_HOST=0.0.0.0` (in the env file) to listen on the Tailscale interface.

## Cookies on neb-server
For server-side authenticated scraping, install Chrome + the Collector extension on the server, log in to target accounts (LinkedIn first), and keep that browser running. Same load-unpacked steps as the local dev flow — see `../packages/extension/README.md`. The bridge port `9867` is loopback by default; agent cookie-pull calls come in via `hypercrawl_cookie_sync` over HTTP MCP and are forwarded to the local bridge.

## Headful on the server (xvfb / virtual display)
Most jobs run headless and need nothing extra. A job that requests a real (non-headless) window — `headless: false` on the `crawl` / `data` / `extract` tools, or `backend: "puppeteer"` with `headless: false` — needs an X display, which a headless server doesn't have. Give it a virtual one with Xvfb:

       sudo apt-get install -y xvfb xauth
       # run the service under a virtual display so headful Chromium has somewhere to draw:
       #   ExecStart=/usr/bin/python3 <repo>/deploy/serve-xvfb.py /usr/bin/node --import tsx packages/cli/src/index.ts serve --transport http

Use `deploy/serve-xvfb.py` with `KillMode=mixed` so stop signals reach the serving Node process while Xvfb remains available during drain. The GCP startup unit uses this launcher; a plain `xvfb-run` wrapper becomes systemd's main process and does not forward its stop signal to Node. When running rootless/containerized, also set `HYPERCRAWL_BROWSER_NOSANDBOX=1` so Chromium launches with `--no-sandbox --disable-dev-shm-usage`.

## Update
       cd ~/hypercrawl && git pull && systemctl --user restart hypercrawl.service

## Logs
       journalctl --user -u hypercrawl.service -f
