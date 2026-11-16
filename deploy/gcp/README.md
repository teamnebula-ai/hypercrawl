# HyperCrawl on GCP — operator runbook

## Guest-network recovery

`hypercrawl-network-watchdog.timer` checks the GCE NIC address and metadata
route every minute. After two failed checks, it restarts `systemd-networkd`
and renews `ens4`, at most once per ten minutes. This covers the guest DHCP
failure seen on September 25, 2026, which left the local HTTP watchdog unable
to observe the public outage. Inspect `systemctl status hypercrawl-network-watchdog.service`
and `journalctl -u hypercrawl-network-watchdog.service` on the VM. If networking
does not return, the independent product uptime monitor on `neb-ops-gcp`
alerts Slack `#tmn-ops`; a GCE VM reset remains the manual recovery path.

The same VM hit a global OOM on September 26 while `hypercrawl.service` still
had a 3 GiB memory ceiling on a 3.9 GiB host. The `90-memory-safety.conf`
drop-in lowers that ceiling to 2300 MiB and sets a 1800 MiB high watermark,
so the crawler is contained before the whole VM loses memory. After
installation, check `systemctl show hypercrawl.service -p MemoryHigh -p MemoryMax`
and the public `/v1/health` response.

Install this drop-in as `zz-memory-safety.conf`. Systemd reads drop-ins in filename
order; the existing `hardening.conf` overrides `90-memory-safety.conf` with a
larger memory limit. The final effective values must be `MemoryHigh=1887436800`
and `MemoryMax=2411724800` bytes. Apply the reviewed drop-in with:

```bash
sudo install -m 0644 deploy/gcp/hypercrawl-memory-safety.conf \
  /etc/systemd/system/hypercrawl.service.d/zz-memory-safety.conf
sudo systemctl daemon-reload
sudo systemctl restart hypercrawl.service
systemctl show hypercrawl.service -p MemoryHigh -p MemoryMax
```

Deploy the full HyperCrawl engine (including authed cookie-pull scraping) to a single GCE VM in a
dedicated GCP+Firebase project, fronted by Caddy auto-TLS and gated by Firebase Auth ID tokens.

> Design spec: [`../../docs/superpowers/specs/2026-05-29-hypercrawl-gcp-deploy-design.md`](../../docs/superpowers/specs/2026-05-29-hypercrawl-gcp-deploy-design.md).
> This runbook provisions what that document specifies. Read it first.

These scripts are **idempotent and re-runnable** but are **not executed automatically** — run them
once, with Shawn, in a gated step. They create billing-linked, internet-facing resources that cost
money.

## What gets created

- A new GCP+Firebase project (`hypercrawl-neb` by default)
- APIs enabled: Compute Engine, Secret Manager, Identity Toolkit (Firebase Auth)
- Service account `hypercrawl-vm@<project>` with `roles/secretmanager.secretAccessor`
- A reserved static external IP
- Firewall rules: `tcp:443` (HTTPS) and `tcp:80` (ACME HTTP-01), from `0.0.0.0/0`
- A GCE VM (Debian 12, `e2-medium`) that self-configures via `vm-startup.sh`:
  Node 22, Chromium + Xvfb, Caddy reverse proxy `:443 -> 127.0.0.1:9967` (from Debian's
  archive; startup deletes the retired Cloudsmith Caddy source list), and a system-level
  `hypercrawl.service` running the HTTP MCP transport through `deploy/serve-xvfb.py` and `xvfb-run`

## Prerequisites

- `gcloud` CLI installed and authenticated (`gcloud auth login`)
- A GCP billing account id (`gcloud billing accounts list` → `XXXXXX-XXXXXX-XXXXXX`)
- A domain you control, where you can add an A record
- The repo cloned locally (you run `hypercrawl auth save/push` from the Mac)

## 1. Run bootstrap

From the repo root:

```bash
PROJECT_ID=hypercrawl-neb REGION=us-central1 ZONE=us-central1-a \
  bash deploy/gcp/bootstrap.sh
```

Override any of `PROJECT_ID`, `REGION`, `ZONE`, `VM_NAME`, `MACHINE` via env vars.

The script is safe to re-run — every resource is checked before it is created.

## 2. Link billing

`bootstrap.sh` stops with instructions if billing is not linked. Either:

```bash
gcloud billing accounts list
BILLING_ACCOUNT_ID=XXXXXX-XXXXXX-XXXXXX bash deploy/gcp/bootstrap.sh
```

or link interactively in the console:
`https://console.cloud.google.com/billing/linkedaccount?project=<project>`

Then re-run bootstrap.

## 3. DNS

`bootstrap.sh` prints the reserved static IP. Create an A record:

```
<your-domain>   A   <static-ip>
```

Caddy needs this resolving before it can obtain a TLS cert. Set the domain on the VM so Caddy picks
it up:

```bash
gcloud compute instances add-metadata <vm-name> --zone=<zone> --project=<project> \
  --metadata=HYPERCRAWL_DOMAIN=<your-domain>
# then on the VM (ssh in): re-run the Caddy step or `sudo systemctl reload caddy`
# after editing /etc/caddy/Caddyfile, or simply recreate the VM to re-run startup.
```

## 4. Enable Firebase Auth + get a Web API key

1. Add this project to Firebase: `https://console.firebase.google.com/` → Add project → pick the
   existing `<project>`.
2. Build → Authentication → Get started. Enable a sign-in provider (e.g. Email/Password or a custom
   provider for service callers).
3. Project settings → General → copy the **Web API key** (used to exchange tokens for ID tokens).

## 5. Mint a Firebase ID token for a service caller

The gate verifies a **Firebase ID token** in `Authorization: Bearer <token>`. Recommended path for a
machine caller (openclaw):

1. Server-side, mint a **custom token** for a fixed uid using the Firebase Admin SDK
   (a service-account JSON with the *Service Account Token Creator* role / Firebase Admin creds).
2. Exchange the custom token for an **ID token** via the Identity Toolkit REST endpoint:

   ```bash
   curl -s "https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=<WEB_API_KEY>" \
     -H 'content-type: application/json' \
     -d '{"token":"<CUSTOM_TOKEN>","returnSecureToken":true}' | jq -r .idToken
   ```

ID tokens expire in ~1h — refresh on the caller using the returned `refreshToken`. (Alternatively,
issue ID tokens against any enabled provider; the gate only checks that the token verifies against
this Firebase project.)

## 6. Seed secrets

Never commit these. `ANTHROPIC_API_KEY` and any Firebase Admin service-account JSON go into Secret
Manager directly:

```bash
printf '%s' "$ANTHROPIC_API_KEY" | gcloud secrets create ANTHROPIC_API_KEY \
    --project=<project> --data-file=- \
  || printf '%s' "$ANTHROPIC_API_KEY" | gcloud secrets versions add ANTHROPIC_API_KEY \
    --project=<project> --data-file=-
```

For sites that support exported sessions, author on the Mac and push:

```bash
# log in to the target in Chrome with the Collector extension loaded, then:
hypercrawl auth save example.com
HYPERCRAWL_GCP_PROJECT=<project> hypercrawl auth push example.com
```

This writes `session/example.com` to Secret Manager; the VM reads the latest version at boot and on
`auth_required`.

### LinkedIn: keep the session in the current Chrome profile

LinkedIn reads use Collector in the Chrome profile where the teammate normally
signs in. Cookie export and hosted browser replay are blocked for LinkedIn.
The local broker and SSH transport carry only the requested rendered page.

1. Load the reviewed Collector extension into that Chrome profile and enable
   its LinkedIn page-reading permission in the popup.
2. Create `~/.config/hypercrawl/collector.json` as an owned mode `0600` file,
   with `extensionId` (the installed extension ID), `token` (32–128 random
   base64url characters), `tenant: "local"`, and `port: 9867`. Generate the token
   directly into that file; do not paste it into chat, shell arguments, or logs.
3. Run the persistent local broker from the reviewed checkout:

   ```bash
   node --import tsx packages/bridge/src/cache-catalog.ts
   node --import tsx packages/bridge/src/collector-main.ts
   ```

   `--config PATH` or `HYPERCRAWL_COLLECTOR_CONFIG` selects another config file.
   Keep this broker running through the machine's service manager. It binds only
   `127.0.0.1:9867`, accepts the configured extension origin, and sends 20-second
   heartbeats so Chrome's extension worker remains available.
4. Package this release's `deploy/gcp/local-stdio.ts` into the plugin marketplace
   source, then install/update through the host's normal plugin command. See
   `docs/linkedin-current-profile.md` for the bundling helper. Chat initialization and LinkedIn reads
   use the broker's authenticated loopback MCP endpoint, without starting a VM
   engine per chat. Other tools acquire their own lazy SSH client only when used.
   That client's adapter allocates a private reverse port, verifies its listener
   is loopback-only and passes the token through stdin. Each chat retains its own remote session state, cancellation and progress;
   closing a peer releases its sessions. An idle-close notice does not drop the
   local LinkedIn connection, and actions are not retried silently.
5. Sign in at `https://www.linkedin.com/` normally. Read an allowed LinkedIn page
   through the MCP client and confirm both repeated reads and the original Chrome
   session remain authenticated. If Collector is unavailable or sign-in is
   needed, the read fails without falling back to cookie replay.

Allowed pages are `/feed/`, `/in/<slug>/`, `/company/<slug>/`, `/school/<slug>/`,
`/mynetwork/`, and `/mynetwork/grow/`, with no query, fragment, or custom port.
This local profile connection is scoped to the existing `local` tenant and the
SSH stdio client. The public hosted MCP endpoint cannot use a teammate's Chrome
profile. An absent local config preserves hosted behavior for other sites;
an invalid config fails closed. Do not copy the Collector token into the hosted
service's environment or configure a public reverse listener.

## 7. Point openclaw at the endpoint

Configure an MCP client at:

```
https://<your-domain>/mcp
```

with header `Authorization: Bearer <Firebase ID token>`. The HyperCrawl tools become callable. A
missing/invalid/expired token returns HTTP 401 with a JSON-RPC error body and runs no tool.

## Logs / operate

```bash
gcloud compute ssh <vm-name> --zone=<zone> --project=<project>
# on the VM:
sudo journalctl -u hypercrawl.service -f
sudo journalctl -u caddy -f
sudo systemctl restart hypercrawl.service
```

## Update the deployed code

The reviewed Instagram rollout in `instagram-org-rollout.json` allows only Shawn
Builds. HyperScale's production URL targets the IAM-protected Cloud Run service in
`teamnebula-ai`; updating the separate VM does not update that service. Build and
deploy the reviewed source to that exact service, preserve its existing configuration
and session key, and merge the JSON values into its environment. Mount the existing
proxy secret as `HYPERCRAWL_INSTAGRAM_PROXY` to keep ordinary crawl egress unchanged.
Verify the serving image digest, both flags, database migrations and authenticated
account path before owner login. Set the action switch to `0` to stop new actions.
The config creates no accounts and does not bypass owner login or API scopes.

The Cloud Run `Dockerfile` typechecks and runs `npm run build:serve`, then starts
`packages/cli/dist/serve.mjs` (not `tsx` on TypeScript sources). After deploying a
release that includes the #230 / REVIEW-D stack, smoke with
`BASE_URL=… AUTH='Authorization: Bearer hc_…' ./scripts/post-deploy-smoke.sh`.

Use a trusted, clean checkout of the reviewed release. Update both the startup
script metadata and commit pin, then invoke the startup runner:

```bash
# on the VM, as the hypercrawl user:
cd ~/hypercrawl
git fetch && git log --oneline origin/main..HEAD   # must print nothing; see below
git fetch && git reset --hard origin/main   # robust vs a diverged working tree
npm install                                  # REQUIRED when deps/lockfile changed
npx playwright install chromium              # REQUIRED when the lockfile bumped Playwright,
                                             #   else scraping fails with "Executable doesn't exist"
sudo systemctl restart hypercrawl.service
# verify (service cold-starts via xvfb + compiled serve.mjs — poll ~30s, not 4s):
curl -sS http://127.0.0.1:9967/healthz       # -> {"ok":true,"status":"alive"}  (the process is up)
curl -sS -f http://127.0.0.1:9967/health | jq .   # readiness; non-zero exit = a critical subsystem is down
# then exercise the data path, which readiness reports as "unknown" until real traffic arrives:
release_commit="$(git rev-parse HEAD)"
gcloud compute instances add-metadata <vm-name> --zone=<zone> --project=<project> \
  --metadata HYPERCRAWL_RELEASE_COMMIT="${release_commit}" \
  --metadata-from-file=startup-script=deploy/gcp/vm-startup.sh
gcloud compute ssh <vm-name> --zone=<zone> --project=<project> \
  --command 'sudo google_metadata_script_runner startup'
```

Startup stops the existing service before changing its checkout, uses `npm ci`,
runs `npm run typecheck` + `npm run build:serve` (emits `packages/cli/dist/serve.mjs`
for the systemd `ExecStart`), installs the matching Chromium binary and starts the
updated unit. It rejects a dirty source checkout. A failed installation can leave
the service stopped; an operator must resolve the error before rerunning it.
Existing database and proxy credential files stay in place. Database provisioning
and migrations use their separate opt-in procedure.

After startup, verify readiness and an authenticated data path on the VM:

```bash
curl -sS http://127.0.0.1:9967/healthz
curl -sS -f http://127.0.0.1:9967/health | jq .
curl -sS -H "Authorization: Bearer hc_..." -H "content-type: application/json" \
  -d '{"query":"specialty coffee roaster"}' http://127.0.0.1:9967/v1/search
```

Check that `git log origin/main..HEAD` is empty before the reset. On 2026-09-27 the VM was
running a local `deployed` branch carrying three commits that were not on `main` (search
provider pinning, off-topic SERP rejection, `.gov` direct routing, the browser pool), and
`reset --hard origin/main` would have removed them from production. Land such commits on
`main` first.

Skipping `npm install` leaves the running service on stale dependencies; skipping
`npx playwright install` after a Playwright bump leaves a stale/missing browser binary,
so `hypercrawl_crawl`/`_map`/`_crawl_site` fail at runtime.
The liveness response proves that the process answers. Readiness checks egress
and configured subsystems; the authenticated search verifies the requested data
path.

## Residential proxy budget

Set `HYPERCRAWL_IPROYAL_PAUSED=1` to refuse new IPRoyal browser sessions and
skip managed crawl recovery while draining. On the VM, configure
`HYPERCRAWL_IPROYAL_PAUSE_FILE=/etc/hypercrawl/iproyal.paused` and create or
remove the marker to pause or resume without restarting the service. Existing
open browsers can finish on their assigned exit while the provider has credit.

For low-balance admission, mount the Residential API token as
`HYPERCRAWL_IPROYAL_API_TOKEN`. HyperCrawl reads the main account's available
traffic from the read-only balance endpoint and admits new IPRoyal sessions only
above `HYPERCRAWL_IPROYAL_RESERVE_GB` (default 0.25). Leave a reserve sized for
the number of concurrent browsers, external consumers, and the 30-second
balance cache. Public HTTP reads stay direct. The health report checks direct
egress and shows paid proxy degradation in `proxy_egress`.

## Enable browser evaluation on the existing VM

Shawn authorized `hypercrawl_browser_evaluate` for the production MCP. The startup
unit enables it on newly provisioned VMs. On the existing VM, install the
reviewed `deploy/gcp/browser-evaluate.conf` as
`/etc/systemd/system/hypercrawl.service.d/95-browser-evaluate.conf`, run
`systemctl daemon-reload`, and restart `hypercrawl.service`. This drop-in
changes only the feature flag; it leaves the credential environment file alone.

After restart, check `/healthz` and `/health`, then request the authenticated
MCP `tools/list` and confirm `hypercrawl_browser_evaluate` appears. Open a
browser session on a harmless page, evaluate a read-only expression, and close
the session. A successful health check alone does not prove tool discovery.

`/health` is the readiness report and it can fail. It checks egress (one CONNECT
through the proxy pool), the configured SearXNG node, and the recent real
outcomes of search/crawl/acquire. A 503 with `checks.egress.status: "down"` and a
407 in its detail means the proxy account's credentials are dead: rotate them in
the vendor dashboard, update `HYPERCRAWL_PROXIES`, `HYPERCRAWL_NATIVE_PROXY` and
`HYPERCRAWL_RESIDENTIAL_PROXY` in `~/hypercrawl-residential.env`, then restart.
That was the state of the box on 2026-09-10, when the old constant `/health`
reported `{"ok":true}` while every browser fetch timed out.

## Serving-process stop contract

The startup unit launches Node through `deploy/serve-xvfb.py`; the matching
memory-safety drop-in uses `KillMode=mixed`. SIGTERM reaches the supervisor,
which signals the serving Node process and waits while it drains work. Xvfb
remains available during drain. systemd removes surviving children after the
supervisor exits or reaches `TimeoutStopSec=30`.

When updating an existing unit, update its `ExecStart` and this drop-in together
through the reviewed deployment path. Changing only the kill policy leaves the
old `xvfb-run` wrapper as the stop recipient. Preserve the existing credential
environment files and other drop-ins. The generated unit reads optional
`/etc/hypercrawl/hypercrawl.env` and `~/hypercrawl-residential.env`; neither this
script nor the launcher writes credentials or selects a new database provider.
Run workers remain disabled until an operator configures both database URLs and
sets `HYPERCRAWL_RUNS_ENABLED=1` after setup and tenant seeding.

## Privileged installation source

Before changing the service checkout, startup fetches one commit into a fresh
root-owned directory in `/run` and extracts it with `git archive`. Root installs
lockfile dependencies there with lifecycle hooks disabled. Playwright OS library
installation and copied systemd/watchdog files use this archive, so the service
account cannot substitute them through its writable checkout. Startup installs
the browser binary and runtime packages as the service user at that same commit.

To pin a reviewed release, supply a full `HYPERCRAWL_RELEASE_COMMIT` through the
root startup environment or GCE instance metadata. An unset pin resolves remote
HEAD once. Both root and the service user need read-only Git access through SSH
or a credential helper. Do not embed credentials in `REPO_URL`; startup rejects
those URLs. The temporary archive is removed on exit. Startup does not run the
separately reviewed opt-in database helpers or write credential environment files.
