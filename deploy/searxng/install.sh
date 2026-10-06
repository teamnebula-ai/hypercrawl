#!/usr/bin/env bash
# Stand up a private SearXNG on loopback for HyperCrawl's search escalation.
# Lean by design: no Docker, no Redis (limiter off), single worker, 127.0.0.1
# only. The box is RAM-constrained and already runs headful Chromium.
set -euo pipefail

BASE=/opt/searxng
SRC=$BASE/searxng-src
VENV=$BASE/venv

id searxng >/dev/null 2>&1 || useradd --system --home-dir "$BASE" --shell /usr/sbin/nologin searxng
mkdir -p "$BASE"
chown searxng:searxng "$BASE"

if [ ! -d "$SRC/.git" ]; then
  sudo -u searxng git clone --depth 1 https://github.com/searxng/searxng "$SRC"
fi

if [ ! -x "$VENV/bin/python" ]; then
  sudo -u searxng python3 -m venv "$VENV"
fi
sudo -u searxng "$VENV/bin/pip" install -q -U pip setuptools wheel
# SearXNG's setup.py execs searx/__init__.py, which imports msgspec at build
# time -- so it must exist BEFORE the package build, and build isolation (which
# starts from an empty overlay) has to be off. Requirements first, then the
# package non-isolated.
sudo -u searxng "$VENV/bin/pip" install -q msgspec
sudo -u searxng "$VENV/bin/pip" install -q -r "$SRC/requirements.txt"
sudo -u searxng "$VENV/bin/pip" install -q --no-build-isolation -e "$SRC"
sudo -u searxng "$VENV/bin/pip" install -q granian

# settings.yml — JSON format ON (off by default), limiter OFF (needs Redis).
if [ ! -f "$BASE/settings.yml" ]; then
  SECRET=$(python3 -c "import secrets;print(secrets.token_hex(32))")
  cat > "$BASE/settings.yml" <<YML
use_default_settings: true
general:
  instance_name: "hypercrawl-searxng"
  # No public UI: this node exists only for HyperCrawl's /search?format=json.
server:
  bind_address: "127.0.0.1"
  port: 8888
  secret_key: "$SECRET"
  limiter: false
  public_instance: false
  image_proxy: false
search:
  safe_search: 0
  formats:
    - html
    - json
YML
  chown searxng:searxng "$BASE/settings.yml"
  chmod 600 "$BASE/settings.yml"
fi

# Keep proxy credentials in the existing HyperCrawl env file. The WSGI entrypoint
# applies them in memory before SearXNG initializes its engine/network clients.
install -o root -g root -m 644 "$(dirname "$0")/hypercrawl_searxng.py" "$BASE/hypercrawl_searxng.py"
HYPERCRAWL_SERVICE_HOME=$(getent passwd hypercrawl | cut -d: -f6 || true)
HYPERCRAWL_SERVICE_HOME=${HYPERCRAWL_SERVICE_HOME:-/home/hypercrawl}

cat > /etc/systemd/system/searxng.service <<UNIT
[Unit]
Description=SearXNG (private metasearch for HyperCrawl) — loopback only
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=searxng
Group=searxng
Environment=SEARXNG_SETTINGS_PATH=$BASE/settings.yml
Environment=PYTHONPATH=$BASE
EnvironmentFile=-/etc/hypercrawl/hypercrawl.env
EnvironmentFile=-$HYPERCRAWL_SERVICE_HOME/hypercrawl-residential.env
WorkingDirectory=$SRC
ExecStart=$VENV/bin/granian --interface wsgi --host 127.0.0.1 --port 8888 --workers 1 hypercrawl_searxng:application
Restart=on-failure
RestartSec=5
MemoryMax=600M
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$BASE

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable searxng
systemctl restart searxng
sleep 6
systemctl is-active searxng
