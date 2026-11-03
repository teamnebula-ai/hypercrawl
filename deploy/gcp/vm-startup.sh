#!/usr/bin/env bash
#
# vm-startup.sh — runs as ROOT on the GCE VM's first boot (passed via
# --metadata-from-file=startup-script by bootstrap.sh).
#
# It self-configures the box: Node 22, git, Chromium OS deps + Xvfb (the engine
# needs a HEADFUL Chromium, so we give it a virtual display), a dedicated
# `hypercrawl` system user, the repo, Playwright's Chromium, a Caddy reverse
# proxy with automatic TLS terminating :443 -> 127.0.0.1:9967, and a system-level
# systemd unit that runs the HTTP MCP transport under xvfb-run.
#
# It mirrors the intent of deploy/install.sh + deploy/hypercrawl.service but is
# adapted for: root-driven first-boot, a SYSTEM-level unit (not --user), Xvfb for
# headful Chromium, and GCP (project id comes from instance metadata, the
# Firebase token gate is on, the HTTP host is loopback behind Caddy).
#
# It is idempotent enough to re-run by hand for debugging (apt/useradd/systemd
# steps tolerate "already there"), but its normal trigger is the one-shot boot.
#
set -euo pipefail

# Begin root release preparation. Keep this function before startup side effects.
prepare_root_release() {
  local repo_url="$1" requested_commit="$2" staging_base="$3" parent fetched
  [ "$(id -u)" = 0 ] || { echo "release preparation requires root" >&2; return 1; }
  if [[ -n "${requested_commit}" && ! "${requested_commit}" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
    echo "release commit must be a full Git object ID" >&2; return 1
  fi
  # The credential helper / SSH agent supplies auth; URLs must contain no token.
  if [[ "${repo_url}" =~ ^https?://[^/]*@ ]]; then
    echo "repository URL must not contain credentials" >&2; return 1
  fi
  parent="${staging_base}"
  [ "$(realpath -e -- "${parent}")" = "${parent}" ] \
    || { echo "release staging path must be canonical" >&2; return 1; }
  while :; do
    if [ "$(stat -c '%u' -- "${parent}")" != 0 ] \
      || [ -n "$(find "${parent}" -maxdepth 0 -perm /022 -print)" ]; then
      echo "release staging ancestors must be root-owned and non-writable" >&2; return 1
    fi
    [ "${parent}" = / ] && break
    parent="$(dirname -- "${parent}")"
  done
  ROOT_RELEASE_STAGE="$(mktemp -d "${staging_base}/hypercrawl-root-release.XXXXXX")"
  trap 'rm -rf -- "${ROOT_RELEASE_STAGE}"' EXIT
  git init --bare --quiet "${ROOT_RELEASE_STAGE}/source.git"
  git -C "${ROOT_RELEASE_STAGE}/source.git" fetch --quiet --depth=1 -- \
    "${repo_url}" "${requested_commit:-HEAD}"
  fetched="$(git -C "${ROOT_RELEASE_STAGE}/source.git" rev-parse 'FETCH_HEAD^{commit}')"
  if [ -n "${requested_commit}" ] && [ "${fetched}" != "${requested_commit}" ]; then
    echo "fetched release does not match requested commit" >&2; return 1
  fi
  HYPERCRAWL_RELEASE_COMMIT="${fetched}"
  ROOT_RELEASE_DIR="${ROOT_RELEASE_STAGE}/release"
  mkdir -m 0700 "${ROOT_RELEASE_DIR}"
  git -C "${ROOT_RELEASE_STAGE}/source.git" archive "${fetched}" \
    | tar -x -C "${ROOT_RELEASE_DIR}"
}
# End root release preparation.


# ----------------------------------------------------------------------------
# Tunables. HYPERCRAWL_DOMAIN MUST be set for Caddy to obtain a real TLS cert.
# Set it via instance metadata (recommended) or edit the default below.
# REPO_URL is the private repo; root and the service user need read access.
# ----------------------------------------------------------------------------
HYPERCRAWL_USER="hypercrawl"
HYPERCRAWL_HOME="/home/${HYPERCRAWL_USER}"
REPO_DIR="${HYPERCRAWL_HOME}/hypercrawl"
REPO_URL="${REPO_URL:-https://github.com/teamnebula-ai/hypercrawl.git}"
HTTP_PORT="9967"
HYPERCRAWL_RELEASE_COMMIT="${HYPERCRAWL_RELEASE_COMMIT:-}"

# Pull config from GCE instance metadata when present (set by bootstrap.sh /
# `gcloud compute instances add-metadata`). Falls back to env / placeholder.
metadata() {
  curl -s -H "Metadata-Flavor: Google" \
    "http://metadata.google.internal/computeMetadata/v1/instance/attributes/$1" 2>/dev/null || true
}
HYPERCRAWL_GCP_PROJECT="${HYPERCRAWL_GCP_PROJECT:-$(metadata HYPERCRAWL_GCP_PROJECT)}"
HYPERCRAWL_DOMAIN="${HYPERCRAWL_DOMAIN:-$(metadata HYPERCRAWL_DOMAIN)}"
# Placeholder so Caddy still parses if the operator hasn't set a domain yet.
# Replace with the real domain (metadata HYPERCRAWL_DOMAIN) before relying on TLS.
HYPERCRAWL_DOMAIN="${HYPERCRAWL_DOMAIN:-hypercrawl.example.com}"

HYPERCRAWL_RELEASE_COMMIT="${HYPERCRAWL_RELEASE_COMMIT:-$(metadata HYPERCRAWL_RELEASE_COMMIT)}"

echo "==> vm-startup: project=${HYPERCRAWL_GCP_PROJECT} domain=${HYPERCRAWL_DOMAIN}"

export DEBIAN_FRONTEND=noninteractive

# ----------------------------------------------------------------------------
# 1) Base packages: git, curl, gnupg, build deps for better-sqlite3, Xvfb.
#    xauth is REQUIRED by xvfb-run (it errors "xauth command not found" without
#    it) and is NOT pulled in under --no-install-recommends, so list it explicitly.
# ----------------------------------------------------------------------------
echo "==> [1/7] apt base packages"
# Caddy's Cloudsmith repo answered 402 Payment Required from 2026-10-11, and a
# stale source list for it fails every apt-get update. Caddy now comes from
# Debian's own archive (step 6), so drop the old source before updating.
# Begin retired apt sources.
drop_retired_apt_sources() {
  local root="${1:-}"
  rm -f "${root}/etc/apt/sources.list.d/caddy-stable.list" \
    "${root}/usr/share/keyrings/caddy-stable-archive-keyring.gpg"
}
# End retired apt sources.
drop_retired_apt_sources
apt-get update -y
apt-get install -y --no-install-recommends \
  ca-certificates curl gnupg git build-essential python3 \
  xvfb xauth

# ----------------------------------------------------------------------------
# 2) Node 22 via NodeSource.
# ----------------------------------------------------------------------------
echo "==> [2/7] Node 22 (NodeSource)"
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
node -v

# ----------------------------------------------------------------------------
# 3) Dedicated system user (no login shell needed beyond running the service).
# ----------------------------------------------------------------------------
echo "==> [3/7] user ${HYPERCRAWL_USER}"
if ! id "${HYPERCRAWL_USER}" >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash "${HYPERCRAWL_USER}"
fi

# ----------------------------------------------------------------------------
# 4) Resolve an authenticated release in root-owned temporary storage. Give root
#    and the service user read-only repository access through SSH / a credential
#    helper. A token-bearing URL is rejected before Git can persist it.
# ----------------------------------------------------------------------------
echo "==> [4/7] prepare pinned release"
prepare_root_release "${REPO_URL}" "${HYPERCRAWL_RELEASE_COMMIT}" /run
# Root dependency installation skips lifecycle hooks. Privileged tools below
# read this archive, never the service-owned source or node_modules.
( cd "${ROOT_RELEASE_DIR}" && npm ci --ignore-scripts )

# Stop an existing service before changing its checkout or dependencies.
if systemctl cat hypercrawl.service >/dev/null 2>&1; then
  systemctl stop hypercrawl.service
fi
if [ ! -d "${REPO_DIR}/.git" ]; then
  sudo -u "${HYPERCRAWL_USER}" git clone "${REPO_URL}" "${REPO_DIR}"
fi
sudo -u "${HYPERCRAWL_USER}" git -C "${REPO_DIR}" fetch --depth=1 origin "${HYPERCRAWL_RELEASE_COMMIT}"
sudo -u "${HYPERCRAWL_USER}" git -C "${REPO_DIR}" checkout --detach "${HYPERCRAWL_RELEASE_COMMIT}"
if [ -n "$(sudo -u "${HYPERCRAWL_USER}" git -C "${REPO_DIR}" status --porcelain --untracked-files=normal)" ]; then
  echo "runtime checkout contains local source changes" >&2
  exit 1
fi

# ----------------------------------------------------------------------------
# 5) Runtime dependencies and browser binary run as the service user. Root
#    installs Chromium OS libraries through the pinned archive's Playwright CLI.
# ----------------------------------------------------------------------------
echo "==> [5/7] npm ci + typecheck + compiled serve + Playwright Chromium"
# Typecheck gates the release; build:serve emits packages/cli/dist/serve.mjs so
# ExecStart runs compiled JS instead of loading TypeScript via tsx (REVIEW-D).
sudo -u "${HYPERCRAWL_USER}" bash -lc "cd '${REPO_DIR}' && npm ci && npm run typecheck && npm run build:serve && node node_modules/playwright/cli.js install chromium"
/usr/bin/node "${ROOT_RELEASE_DIR}/node_modules/playwright/cli.js" install-deps chromium

# ----------------------------------------------------------------------------
# 6) Caddy (Debian archive) — reverse proxy :443 -> 127.0.0.1:9967 with
#    automatic TLS for HYPERCRAWL_DOMAIN. Caddy handles ACME (HTTP-01 on :80).
# ----------------------------------------------------------------------------
echo "==> [6/7] Caddy + Caddyfile"
if ! command -v caddy >/dev/null 2>&1; then
  apt-get install -y caddy
fi

# Write the Caddyfile. Caddy auto-provisions a cert for the domain and proxies
# the MCP traffic to the loopback HTTP transport. The Firebase token gate runs
# inside the app, so Caddy passes requests straight through.
cat > /etc/caddy/Caddyfile <<EOF
# Managed by deploy/gcp/vm-startup.sh — edit HYPERCRAWL_DOMAIN, then:
#   systemctl reload caddy
${HYPERCRAWL_DOMAIN} {
	reverse_proxy 127.0.0.1:${HTTP_PORT}
}
EOF
systemctl enable caddy
systemctl restart caddy

# ----------------------------------------------------------------------------
# 7) System-level systemd unit. Runs as the hypercrawl user, wraps ExecStart in
#    xvfb-run so headful Chromium has a display, sets the GCP project + loopback
#    HTTP host (Caddy fronts it), and keeps the Firebase auth gate ENABLED
#    (we never set HYPERCRAWL_AUTH_DISABLED here).
# ----------------------------------------------------------------------------
echo "==> [7/7] systemd unit"
cat > /etc/systemd/system/hypercrawl.service <<EOF
[Unit]
Description=HyperCrawl — web-automation MCP (HTTP transport, headful via Xvfb)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${HYPERCRAWL_USER}
WorkingDirectory=${REPO_DIR}
# GCP project the Secret Manager session loader reads from.
Environment=HYPERCRAWL_GCP_PROJECT=${HYPERCRAWL_GCP_PROJECT}
# Bind loopback only — Caddy terminates TLS and proxies to us.
Environment=HYPERCRAWL_HTTP_HOST=127.0.0.1
Environment=HYPERCRAWL_HTTP_PORT=${HTTP_PORT}
# The production MCP exposes page evaluation to authenticated callers.
Environment=HYPERCRAWL_EVALUATE=1
# Optional operator-owned files preserve managed database and proxy credentials.
EnvironmentFile=-/etc/hypercrawl/hypercrawl.env
EnvironmentFile=-${HYPERCRAWL_HOME}/hypercrawl-residential.env
# The supervisor forwards stop signals only to Node while xvfb-run keeps X alive.
ExecStart=/usr/bin/python3 ${REPO_DIR}/deploy/serve-xvfb.py /usr/bin/node packages/cli/dist/serve.mjs serve --transport http
# `always`, not `on-failure`: a clean or SIGKILL'd exit stays down otherwise (2026-09-14 OOM outage).
Restart=always
RestartSec=5

# Memory ceiling, the backstop behind the in-process browser cap. Each Chromium costs
# ~460MB on a 3.9GB box shared with SearXNG, so an unbounded run took the whole VM down
# — sshd and SearXNG included. Confining the kill to this cgroup is the point.
MemoryHigh=2500M
MemoryMax=3G
OOMPolicy=stop
# Chromium orphans survive a killed launch; take the whole cgroup so a restart does not
# inherit the last run's zombies.
KillMode=control-group
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
EOF

install -d -m 0755 /etc/systemd/system/hypercrawl.service.d
install -m 0644 "${ROOT_RELEASE_DIR}/deploy/gcp/hypercrawl-memory-safety.conf" \
  /etc/systemd/system/hypercrawl.service.d/90-memory-safety.conf
# A crash loop should give up loudly rather than restart every 5s forever.
cat > /etc/systemd/system/hypercrawl.service.d/ratelimit.conf <<'EOF'
[Unit]
StartLimitIntervalSec=300
StartLimitBurst=10
EOF

# Liveness probe. Restart=always only covers a process that EXITS; the failure seen on
# 2026-09-14 was the other kind — the server stayed up and stopped ANSWERING, so systemd
# saw a healthy main PID throughout while every request timed out. Liveness has to be
# tested from outside the process, over the interface callers actually use. Two
# consecutive failures, so one slow moment under load is not mistaken for death.
# It probes /healthz (liveness), not /health: /health is the readiness report and answers
# 503 when egress or SearXNG is down, and restarting cannot fix a dead proxy account.
cat > /etc/systemd/system/hypercrawl-health.service <<EOF
[Unit]
Description=HyperCrawl health probe — restart the service when it stops answering
After=hypercrawl.service

[Service]
Type=oneshot
ExecStart=/bin/sh -c 'for i in 1 2; do if curl -fsS -m 10 -o /dev/null http://127.0.0.1:${HTTP_PORT}/healthz; then exit 0; fi; sleep 5; done; echo "hypercrawl /healthz failed twice — restarting"; systemctl restart hypercrawl.service'
EOF

cat > /etc/systemd/system/hypercrawl-health.timer <<'EOF'
[Unit]
Description=Probe HyperCrawl's /healthz every minute

[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
RandomizedDelaySec=10
AccuracySec=5s
Unit=hypercrawl-health.service

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now hypercrawl.service
systemctl enable --now hypercrawl-health.timer
# Repair a guest NIC that has lost DHCP/metadata reachability. A local HTTP
# probe cannot see this failure while the service process still answers.
install -d -m 0755 /usr/local/libexec
install -m 0755 "${ROOT_RELEASE_DIR}/deploy/gcp/network-watchdog.sh" \
  /usr/local/libexec/hypercrawl-network-watchdog
install -m 0644 "${ROOT_RELEASE_DIR}/deploy/gcp/hypercrawl-network-watchdog.service" \
  /etc/systemd/system/hypercrawl-network-watchdog.service
install -m 0644 "${ROOT_RELEASE_DIR}/deploy/gcp/hypercrawl-network-watchdog.timer" \
  /etc/systemd/system/hypercrawl-network-watchdog.timer
systemctl daemon-reload
systemctl enable --now hypercrawl-network-watchdog.timer
systemctl status --no-pager hypercrawl.service | head -10 || true

echo "==> vm-startup complete."
