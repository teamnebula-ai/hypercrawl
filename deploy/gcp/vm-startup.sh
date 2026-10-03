#!/usr/bin/env bash
#
# vm-startup.sh — runs as ROOT on the GCE VM's first boot (passed via
# --metadata-from-file=startup-script by bootstrap.sh).
#
# It self-configures the box: Node 20, git, Chromium OS deps + Xvfb (the engine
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

# ----------------------------------------------------------------------------
# Tunables. HYPERCRAWL_DOMAIN MUST be set for Caddy to obtain a real TLS cert.
# Set it via instance metadata (recommended) or edit the default below.
# REPO_URL is the private repo — see the DEPLOY KEY note further down.
# ----------------------------------------------------------------------------
HYPERCRAWL_USER="hypercrawl"
HYPERCRAWL_HOME="/home/${HYPERCRAWL_USER}"
REPO_DIR="${HYPERCRAWL_HOME}/hypercrawl"
REPO_URL="${REPO_URL:-https://github.com/teamnebula-ai/hypercrawl.git}"
HTTP_PORT="9967"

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

echo "==> vm-startup: project=${HYPERCRAWL_GCP_PROJECT} domain=${HYPERCRAWL_DOMAIN}"

export DEBIAN_FRONTEND=noninteractive

# ----------------------------------------------------------------------------
# 1) Base packages: git, curl, gnupg, build deps for better-sqlite3, Xvfb.
#    xauth is REQUIRED by xvfb-run (it errors "xauth command not found" without
#    it) and is NOT pulled in under --no-install-recommends, so list it explicitly.
# ----------------------------------------------------------------------------
echo "==> [1/7] apt base packages"
apt-get update -y
apt-get install -y --no-install-recommends \
  ca-certificates curl gnupg git build-essential python3 \
  xvfb xauth

# ----------------------------------------------------------------------------
# 2) Node 20 via NodeSource.
# ----------------------------------------------------------------------------
echo "==> [2/7] Node 20 (NodeSource)"
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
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
# 4) Clone the repo as the hypercrawl user.
#
#    NOTE — PRIVATE REPO: teamnebula-ai/hypercrawl is private, so an unauthed
#    HTTPS clone WILL fail on a fresh VM. Provision access ONE of these ways
#    before/at boot:
#      a) Deploy key (recommended): create a read-only deploy key on the repo,
#         drop the private half at ${HYPERCRAWL_HOME}/.ssh/id_ed25519 (mode 600,
#         owned by ${HYPERCRAWL_USER}), and set REPO_URL to the SSH form
#         git@github.com:teamnebula-ai/hypercrawl.git
#      b) Fine-grained PAT with `contents:read`, embedded in REPO_URL as
#         https://x-access-token:<TOKEN>@github.com/teamnebula-ai/hypercrawl.git
#    Keep any token/key OUT of this script and out of metadata logs — inject it
#    via a secret-mounted file or a manual scp, then re-run this step.
# ----------------------------------------------------------------------------
echo "==> [4/7] clone repo"
if [ ! -d "${REPO_DIR}/.git" ]; then
  sudo -u "${HYPERCRAWL_USER}" git clone "${REPO_URL}" "${REPO_DIR}" \
    || { echo "clone failed — see PRIVATE REPO note in vm-startup.sh (deploy key / PAT needed)" >&2; exit 1; }
else
  echo "    repo already present — pulling latest"
  sudo -u "${HYPERCRAWL_USER}" git -C "${REPO_DIR}" pull --ff-only || true
fi

# ----------------------------------------------------------------------------
# 5) npm install + Playwright Chromium with its OS deps (headful-capable).
#    --with-deps installs the system libraries Chromium needs; run as root via
#    npx so apt can install them, then the browser binary lands in the user's
#    cache when invoked by the service. We run install as the service user so
#    node_modules ownership is correct, and the Playwright deps as root.
# ----------------------------------------------------------------------------
echo "==> [5/7] npm install + Playwright Chromium"
sudo -u "${HYPERCRAWL_USER}" bash -lc "cd '${REPO_DIR}' && npm install"
# Install Chromium + its apt deps. PLAYWRIGHT_BROWSERS_PATH defaults to the
# invoking user's cache; run the browser download as the service user so the
# binary is where the service will look for it, and let --with-deps pull OS libs.
sudo -u "${HYPERCRAWL_USER}" bash -lc "cd '${REPO_DIR}' && npx playwright install chromium"
( cd "${REPO_DIR}" && npx playwright install-deps chromium )

# ----------------------------------------------------------------------------
# 6) Caddy (official apt repo) — reverse proxy :443 -> 127.0.0.1:9967 with
#    automatic TLS for HYPERCRAWL_DOMAIN. Caddy handles ACME (HTTP-01 on :80).
# ----------------------------------------------------------------------------
echo "==> [6/7] Caddy + Caddyfile"
if ! command -v caddy >/dev/null 2>&1; then
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  apt-get update -y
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
# xvfb-run gives headful Chromium a virtual display on a headless VM.
ExecStart=/usr/bin/xvfb-run -a /usr/bin/env npx tsx packages/cli/src/index.ts serve --transport http
# \`always\`, not \`on-failure\`: the 2026-09-14 outage ended with the process GONE —
# concurrent Chromium launches exhausted the box and the OOM killer took node with them.
# \`on-failure\` does not cover every way that ends, and the service must come back
# whatever killed it.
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

# A crash loop should give up loudly rather than restart every 5s forever.
mkdir -p /etc/systemd/system/hypercrawl.service.d
cat > /etc/systemd/system/hypercrawl.service.d/ratelimit.conf <<'EOF'
[Unit]
StartLimitIntervalSec=300
StartLimitBurst=10
EOF

# Liveness probe. Restart=always only covers a process that EXITS; the failure seen on
# 2026-09-14 was the other kind — the server stayed up and stopped ANSWERING, so systemd
# saw a healthy main PID throughout while every request timed out. Liveness has to be
# tested from outside the process. The hard part is a long crawl_site call (headful Chromium,
# up to the tool's 300s deadline): it does heavy synchronous work that starves this
# single-process server, so /health times out for the whole crawl — BUSY, not dead. Two-strikes-
# and-restart killed every enterprise crawl at ~60s, the exact request tmn-email-agent's ICP
# verifier depends on. The tell is CPU: a healthy-but-idle server answers /health (its loop is
# free), so a /health timeout means the loop is blocked — if the service is burning CPU it is
# busy (a crawl), if CPU is flat nothing is progressing and it is hung. Restart only the hung
# case, after two consecutive readings (~2 min) to ride out a blip; a single 200 clears the count.
cat > /etc/systemd/system/hypercrawl-health.service <<EOF
[Unit]
Description=HyperCrawl health probe — restart the service when it stops answering
After=hypercrawl.service

[Service]
Type=oneshot
ExecStart=/bin/sh -c 'C=/run/hypercrawl-health.failcount; if curl -fsS -m 15 -o /dev/null http://127.0.0.1:${HTTP_PORT}/health; then rm -f "\$C"; exit 0; fi; a=\$(systemctl show hypercrawl.service -p CPUUsageNSec --value 2>/dev/null); sleep 3; b=\$(systemctl show hypercrawl.service -p CPUUsageNSec --value 2>/dev/null); case "\$a\$b" in ""|*[!0-9]*) a=0; b=0;; esac; d=\$((b - a)); if [ "\$d" -gt 100000000 ]; then rm -f "\$C"; echo "hypercrawl /health unresponsive but BUSY (CPU +\$((d/1000000))ms/3s) — a long crawl starves /health; alive, not restarting"; exit 0; fi; n=\$(cat "\$C" 2>/dev/null || echo 0); n=\$((n+1)); printf %s "\$n" > "\$C"; if [ "\$n" -ge 2 ]; then rm -f "\$C"; echo "hypercrawl /health unresponsive and IDLE (CPU +\$((d/1000000))ms/3s) x\$n — hung, restarting"; systemctl restart hypercrawl.service; else echo "hypercrawl /health unresponsive and idle (\$n/2) — watching, not yet a restart"; fi'
EOF

cat > /etc/systemd/system/hypercrawl-health.timer <<'EOF'
[Unit]
Description=Probe HyperCrawl's /health every minute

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
systemctl status --no-pager hypercrawl.service | head -10 || true

echo "==> vm-startup complete."
