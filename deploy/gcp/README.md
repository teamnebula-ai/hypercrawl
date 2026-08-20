# HyperCrawl on GCP — operator runbook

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
  Node 20, Chromium + Xvfb, Caddy reverse proxy `:443 -> 127.0.0.1:9967`, and a system-level
  `hypercrawl.service` running the HTTP MCP transport under `xvfb-run`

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

Sessions are authored on the Mac and pushed (this is the engineering work in Units A/B):

```bash
# log in to the target in Chrome with the Collector extension loaded, then:
hypercrawl auth save linkedin.com
HYPERCRAWL_GCP_PROJECT=<project> hypercrawl auth push linkedin.com
```

This writes `session/linkedin.com` to Secret Manager; the VM reads the latest version at boot and on
`auth_required`.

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

## Database (milestone 0 — run primitives)

`vm-startup.sh` provisions Postgres and applies the schema automatically, so the
registry, capability memory, change tracking, and the run primitives
(runs/datasets/schedules/webhooks) work instead of degrading silently. Two modes:

- **Local (default)** — installs Postgres on the VM and creates a `hypercrawl`
  database owned by a `hypercrawl` role, reachable over the loopback unix socket
  with peer auth (the service runs as the `hypercrawl` OS user), so **no password
  is stored**. `DATABASE_URL=postgresql://hypercrawl@/hypercrawl?host=/var/run/postgresql`.
- **External** — set instance metadata `HYPERCRAWL_DATABASE_URL` to a Neon or
  Cloud SQL connection string and the startup uses it verbatim, provisioning
  nothing locally. This is the off-box escape hatch; no code change needed.

  ```bash
  gcloud compute instances add-metadata hypercrawl-vm --zone <zone> \
    --metadata HYPERCRAWL_DATABASE_URL='postgresql://user:pass@host/db?sslmode=require'
  # then re-run startup (recreate the VM) or run the provision + migrate steps by hand.
  ```

The systemd unit gets `DATABASE_URL`, `APP_DATABASE_URL`, and
`HYPERCRAWL_RUN_WORKERS=1` (the last starts the executor, scheduler, and webhook
delivery loops in this hosted process).

**Provisioning the already-running VM** (the scripts are idempotent):

```bash
# on the VM, as ROOT (installs Postgres, creates role + db):
sudo env HYPERCRAWL_USER=hypercrawl bash ~hypercrawl/hypercrawl/deploy/gcp/provision-db.sh
# then as the hypercrawl user (apply schema + seed the 'local' tenant):
sudo -u hypercrawl env REPO_DIR=~hypercrawl/hypercrawl \
  DATABASE_URL='postgresql://hypercrawl@/hypercrawl?host=/var/run/postgresql' \
  bash ~hypercrawl/hypercrawl/deploy/gcp/db-migrate.sh
# add the DB env to the unit and restart (or recreate the VM to re-run startup):
sudo systemctl restart hypercrawl.service
```

The migrate step is idempotent (drizzle tracks applied migrations; the RLS
bootstrap and tenant seed are guarded), so run it on every deploy that ships a
new migration.

## Update the deployed code

```bash
# on the VM, as the hypercrawl user:
cd ~/hypercrawl
git fetch && git reset --hard origin/main   # robust vs a diverged working tree
npm install                                  # REQUIRED when deps/lockfile changed
npx playwright install chromium              # REQUIRED when the lockfile bumped Playwright,
                                             #   else scraping fails with "Executable doesn't exist"
DATABASE_URL='postgresql://hypercrawl@/hypercrawl?host=/var/run/postgresql' \
  bash deploy/gcp/db-migrate.sh              # REQUIRED when a new migration shipped
sudo systemctl restart hypercrawl.service
# verify (service cold-starts via xvfb-run+tsx — poll ~30s, not 4s):
curl -sS http://127.0.0.1:9967/health        # -> {"ok":true}   (gated root -> 401)
```

Skipping `npm install` leaves the running service on stale dependencies; skipping
`npx playwright install` after a Playwright bump leaves a stale/missing browser binary,
so `hypercrawl_crawl`/`_map`/`_crawl_site` fail at runtime even though `/health` is 200.
Skipping `db-migrate.sh` after a schema change leaves the service running against an
out-of-date database (a new run-primitive table missing, etc.).
