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

## Database for run primitives

`vm-startup.sh` provisions Postgres and applies the schema automatically, so the
registry, capability memory, change tracking, and the run primitives
(runs, datasets, schedules, and webhooks) keep their state. It supports two
modes:

- **Local (default).** The installer creates a `hypercrawl_owner` NOLOGIN role
  for the database and schema. The peer-authenticated `hypercrawl` login has no
  superuser, role-management, database-creation, or BYPASSRLS rights. Service
  connections assume `hypercrawl_service` for global workers. Request
  transactions switch to `hypercrawl_app`. The local Postgres administrator
  runs migrations. The runtime login receives the service and app roles, with
  no membership in `hypercrawl_owner`. Local peer auth needs no password.
- **External.** Set `HYPERCRAWL_DATABASE_URL` to a least-privileged runtime
  login. Put the administrator connection in the root-only
  `/run/hypercrawl/database-admin-url` file before startup, or export it as the
  one-shot `HYPERCRAWL_DATABASE_ADMIN_URL` process variable. Startup uses the admin connection to create the
  `hypercrawl_service` and `hypercrawl_app` roles, grant them to the runtime
  login, and apply migrations. The systemd service receives the runtime URL.
  The admin login must be able to create roles, including the BYPASSRLS service
  role. Startup exits before service installation when the admin lacks that
  authority.

  ```bash
  gcloud compute instances add-metadata hypercrawl-vm --zone <zone> \
    --metadata HYPERCRAWL_DATABASE_URL='postgresql://runtime:pass@host/db?sslmode=require',HYPERCRAWL_BOOTSTRAP_FIREBASE_UID='<firebase-uid>'
  sudo install -d -m 0700 /run/hypercrawl
  sudo install -m 0600 /path/to/database-admin-url /run/hypercrawl/database-admin-url
  # then re-run startup (recreate the VM) or run the provision + migrate steps by hand.
  ```

For both modes, startup fetches one commit into the root-owned bare mirror at
`/var/lib/hypercrawl/migration-source.git`. Set `HYPERCRAWL_RELEASE_COMMIT` to a
full commit ID to pin a release. Without a pin, startup resolves the remote
`HEAD` once and uses that ID for the service checkout and migration archive. It
rejects service-owned changes before installation. The migration release uses
`npm ci --ignore-scripts`; the runtime account does not execute migration code
or receive the administrator URL.

Private SSH repositories need read-only Git credentials for root and the
`hypercrawl` user because each identity fetches the pinned commit. Store each
private key in that identity's `.ssh` directory with mode `0600`. An HTTPS
`REPO_URL` with a fine-grained read token also serves both fetches; keep it out
of metadata logs.

The installer writes database URLs to `/etc/hypercrawl/hypercrawl.env` with mode
`0600`; the systemd unit reads that file before dropping to the service user.
The unit file and startup logs never contain an external database password.
`HYPERCRAWL_RUN_WORKERS=1` starts the executor, scheduler, and webhook delivery
loops in the hosted process.

Startup enrolls `HYPERCRAWL_BOOTSTRAP_FIREBASE_UID` into the `local` tenant.
HTTP MCP authentication resolves each Firebase UID through
`users.active_tenant_id` and returns 403 for users without an enrollment.

The startup script supports reruns. It stops the existing worker before package
or schema changes, applies migrations, rewrites the private environment file,
and restarts the service:

```bash
sudo google_metadata_script_runner startup
```

The migrate step is idempotent (drizzle tracks applied migrations; the RLS
bootstrap and tenant seed are guarded), so run it on every deploy that ships a
new migration.

## Update the deployed code

```bash
# From a trusted checkout, choose the reviewed commit.
release_commit="$(git rev-parse HEAD)"
gcloud compute instances add-metadata <vm-name> --zone <zone> \
  --metadata HYPERCRAWL_RELEASE_COMMIT="${release_commit}"
gcloud compute ssh <vm-name> --zone <zone> \
  --command 'sudo google_metadata_script_runner startup'

# After startup, verify the loopback service.
gcloud compute ssh <vm-name> --zone <zone> \
  --command 'curl -sS http://127.0.0.1:9967/health'
```

The startup runner checks out the pinned commit, runs `npm ci`, installs the
Playwright browser, applies migrations, and restarts the service. It exits on a
dirty source checkout or a commit mismatch.
