# HyperCrawl deploy

## Where it runs

Production HyperCrawl is the GCP VM `hypercrawl-vm` (project `hypercrawl-neb`), public at
`https://mcp.hypercrawl.teamnebula.ai/mcp`. Grok bots, Claude Code, HyperScale and NEBOS dev
call that host. The VM holds the saved browser logins. Merging to `main` does not deploy the
VM. Update steps are below. The same machine also runs `hypercrawl-staging.service`.

Cloud Run service `hypercrawl` in project `teamnebula-ai` is deleted. ENG-2096, below, is the
record of that move. `/tmp` on Cloud Run was memory, so that service used a 1-hour browser
temp sweep (`deploy/cloudrun-upgrade.md`). That limit does not apply to the VM.

`hypercrawl.teamnebula.ai` without the `mcp.` prefix redirects to the marketing site. Never use
it as an MCP address.

## Merging Cloud Run into the VM (ENG-2096)

Shawn kept one production deployment, on the VM, because it holds the persistent browser
profiles and Collector already pushes saved logins there. Step 1 (GET `/mcp` answers 405, so
Collector stops polling) shipped in #638.

Checked 2026-12-10. The VM is running commit `9913e24`, built and restarted at 2026-12-09
09:39 UTC. The cutover variables below are set in the VM env files. A dry run of
`scripts/merge-cloudrun-into-vm.ts` against both production databases inserted nothing:

    table                      source  already_in_target  to_insert  conflicts
    tenants                    2       2                  0          0
    users                      2       2                  0          0
    api_keys                   14      14                 0          0
    platform_accounts          3       3                  0          0
    instagram_action_receipts  4       4                  0          0
    re-encrypted blobs: 0

HyperScale secret `hyperscale-hypercrawl-api-url` version 2, the version `hyperflow-one`
mounts, and latest are `https://mcp.hypercrawl.teamnebula.ai`. NEBOS dev (`nebos-api` in
project `nebos-dev`, revision `nebos-api-00876-hvw`) sets `HYPERCRAWL_MCP_URL` to
`https://mcp.hypercrawl.teamnebula.ai/mcp`. `nebos-prod` revision `nebos-api-00109-qd7` does
not set that variable. `deploy-prod.yml` never did, and `nebos-dev` is the environment that
serves users. The Cloud Run uptime probe is gone from nebos-v2 `ops/product-uptime.py` and
from the script installed on `neb-ops-gcp`.

A shared `HYPERCRAWL_MCP_TOKEN` runs as the server default tenant. On the VM that tenant is
`local`, so NEBOS crawls that use the shared token use the `local` tenant's saved logins. An
`hc_` key bound to a tenant is a NEBOS secret change. Callers of `/crawl` and `/apply` use
the VM's `HYPERCRAWL_REST_TOKEN`. Cloud Run's secret `hypercrawl-rest-token` is a different
value. Cloud Run was deleted without the one-week rollback window in step 7, so pointing a
caller back at that service is no longer a rollback. A live HyperScale Instagram action was
not re-run on 2026-12-10.

### VM environment

These variables are already in the VM env files. Keep the VM's own `DATABASE_URL`,
`SESSION_ENC_KEY`, `HYPERCRAWL_REST_TOKEN`, `HYPERCRAWL_TENANT_ID=local` and OAuth settings.

| Variable | Value comes from | Why |
|---|---|---|
| `HYPERCRAWL_MCP_TOKEN` | secret `hypercrawl-mcp-token` (project `teamnebula-ai`) | NEBOS's connector sends this exact value as its bearer (NEBOS secret `<tenant>--hypercrawl` holds the same value) |
| `HYPERCRAWL_PROVISIONING_TOKEN` | secret `HYPERCRAWL_PROVISIONING_TOKEN` (`teamnebula-ai`, same value as in `nebos-dev` and `nebos-prod`) | NEBOS's key broker calls `/internal/mcp-credentials` with it |
| `HYPERCRAWL_NEBOS_AUTHORIZATION_URL` | literal, copy from the Cloud Run service (it points at the `nebos-dev` API) | broker-issued keys are re-checked against NEBOS on use |
| `HYPERCRAWL_INSTAGRAM_ACTIONS` | literal `1` | HyperScale's Instagram actions; off means 503 |
| `HYPERCRAWL_INSTAGRAM_ORG_IDS` | literal, copy from the Cloud Run service | the orgs allowed to enroll Instagram accounts |
| `HYPERCRAWL_INSTAGRAM_PROXY` | secret `hyper-56349ee0-cc63-11f1-990f-cff03ba90a9b` version 1 (`teamnebula-ai`) | the Instagram exit the enrolled accounts were pinned to |

Already on the VM, nothing to do: unblocker, residential and native proxy, JEV
(`/etc/hypercrawl/hypercrawl.env`), Hermes and SearXNG (the VM uses its own). Not carried
over: `HYPERCRAWL_BROWSER_NOSANDBOX`, `HYPERCRAWL_BROWSER_TEMP_MAX_AGE_HOURS`,
`HYPERCRAWL_PROFILE_MIN_FREE_BYTES` (Cloud Run container settings) and `HYPERCRAWL_AUTH_DISABLED`.

Two behavior changes that are now in effect:

- A caller using the shared `HYPERCRAWL_MCP_TOKEN` runs as the server's default tenant. That is
  `hyperscale` on Cloud Run and `local` on the VM, so NEBOS's crawls will use the `local`
  tenant's saved logins and history. Giving NEBOS an `hc_` key bound to a tenant instead is a
  NEBOS secret change, not a code change.
- Cloud Run's `HYPERCRAWL_REST_TOKEN` (secret `hypercrawl-rest-token`) differs from the VM's.
  Any caller of Cloud Run's `/crawl` or `/apply` must switch to the VM's token.

### Copy the data

`scripts/merge-cloudrun-into-vm.ts` copies tenants, users, API keys, platform accounts and
Instagram receipts from the Cloud Run database into the VM database. Ids are kept, so every
existing `hc_` key (HyperScale's, NEBOS's broker keys) resolves to the same tenant. Account
credentials are decrypted with Cloud Run's `SESSION_ENC_KEY` and re-encrypted with the VM's.
Rows already in the VM are skipped, so it is safe to rerun. Any collision (slug, email, key
hash, account label, idempotency key) or a credential that will not decrypt blocks the whole
copy and nothing is written. `request_log` and `capability_memory` are not copied.

    export SOURCE_DATABASE_URL="$(gcloud secrets versions access 2 --secret hypercrawl-cloudrun-runtime-database-url --project teamnebula-ai)"
    export TARGET_DATABASE_URL="$(gcloud secrets versions access latest --secret hypercrawl-database-url --project hypercrawl-neb)"
    export SOURCE_SESSION_ENC_KEY="$(gcloud secrets versions access 2 --secret hypercrawl-session-enc-key --project teamnebula-ai)"
    export TARGET_SESSION_ENC_KEY="$(gcloud secrets versions access latest --secret hypercrawl-session-enc-key --project hypercrawl-neb)"
    npx tsx scripts/merge-cloudrun-into-vm.ts          # dry run, the default
    npx tsx scripts/merge-cloudrun-into-vm.ts --apply  # one transaction on the VM database

Dry run on 2026-12-08, before `--apply` (read-only, both production databases):

    table                      source  already_in_target  to_insert  conflicts
    tenants                    2       1                  1          0
    users                      2       0                  2          0
    api_keys                   14      0                  14         0
    platform_accounts          3       0                  3          0
    instagram_action_receipts  4       0                  4          0
    re-encrypted blobs: 6

Both databases have a tenant `hyperscale`; the VM's row is kept and Cloud Run's three
accounts join it. HyperScale reads under that tenant will then also see the VM's two X
accounts already in it.

### Cutover order

This order already ran. Do not run it again. The 2026-12-10 check above is the current state.
Cloud Run was deleted before the week of rollback in step 7.

1. Merge the code that will run on the VM and deploy it (Update the VM, below).
2. Add the variables above to the VM env file and restart. Check `/health`, then call `/mcp`
   with the shared token and with one `hc_` key to confirm both are accepted.
3. Run the dry run. Stop if it shows a conflict.
4. Pause HyperScale's Instagram actions and NEBOS's HyperCrawl calls, so Cloud Run takes no
   new writes. Run `--apply`, then the dry run again: every `to_insert` should be 0.
5. Repoint callers: the nebos-v2 PR that sets `HYPERCRAWL_MCP_URL` to
   `https://mcp.hypercrawl.teamnebula.ai/mcp`, and the HyperScale secret
   `hyperscale-hypercrawl-api-url` to `https://mcp.hypercrawl.teamnebula.ai`.
6. Watch the VM journal and a HyperScale Instagram action end to end.
7. Leave Cloud Run running for a week as the rollback (repoint the callers back), then scale
   it to zero, remove the Cloud Run uptime probe in nebos-v2 `ops/product-uptime.py`, and
   delete the service.

Risks: the VM is one `e2-medium` (2 vCPU, 4 GB, about 1.7 GB in use) and also runs the staging
service (`hypercrawl-staging.service`), so a staging crawl competes with production. Cloud Run
scaled out; the VM does not.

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
