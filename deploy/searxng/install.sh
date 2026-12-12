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

# Proxy pool for SearXNG's OWN outbound engine requests.
#
# This is the whole reason the node stops working. SearXNG is a metasearch
# front end: it asks Brave, DuckDuckGo, Google CSE and Startpage itself, from
# THIS host's IP. HYPERCRAWL_PROXIES configures HyperCrawl's browser fetches and
# never reaches those requests, so on a production host every engine had suspended
# the VM's datacenter exit at once:
#   unresponsive_engines: [["brave","Suspended: too many requests"],
#     ["duckduckgo","CAPTCHA"],["google cse","Suspended: too many requests"],
#     ["startpage","Suspended: CAPTCHA"]]
# and /search returned an empty result set that looked like "no hits".
#
# Values are read from the environment at install time and land only in
# settings.yml, which is mode 600 and owned by searxng -- they carry proxy
# credentials, so they are never echoed and never committed.
# Default: the service account's env file, found through its home directory rather than
# a hardcoded path, so a box whose service user lives elsewhere still resolves it.
SERVICE_HOME=$(getent passwd hypercrawl | cut -d: -f6)
ENV_FILE=${HYPERCRAWL_ENV_FILE:-${SERVICE_HOME:+$SERVICE_HOME/hypercrawl-residential.env}}
if [ -n "$ENV_FILE" ] && [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

# Precedence: a SearXNG-specific list, else the shared rotation pool, else the
# single residential exit. A pool is much better than one exit here -- SearXNG
# rotates round-robin over every entry, so four engines per query spread across
# the pool instead of hammering one IP.
# Exported, resolved, under the documented name: the python block below reads it from
# the environment rather than argv, because these URLs carry proxy credentials.
export HYPERCRAWL_SEARXNG_PROXIES=${HYPERCRAWL_SEARXNG_PROXIES:-${HYPERCRAWL_PROXIES:-${HYPERCRAWL_RESIDENTIAL_PROXY:-}}}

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

# The outgoing block is REGENERATED on every run, between markers, so an
# existing install picks up a proxy change. The create-if-absent above cannot do
# that: it is why the deployed node kept its original proxy-less settings.yml
# long after a pool was configured for HyperCrawl.
python3 - "$BASE/settings.yml" <<'PYEOF'
import os, sys, re
path = sys.argv[1]
begin, end = "# >>> hypercrawl-outgoing (managed)", "# <<< hypercrawl-outgoing"
text = open(path).read()
text = re.sub(re.escape(begin) + r".*?" + re.escape(end) + r"\n?", "", text, flags=re.S)
raw = os.environ.get("HYPERCRAWL_SEARXNG_PROXIES", "").strip()
members = [p.strip() for p in raw.split(",") if p.strip()]
if members:
    entries = "\n".join(f'      - "{m}"' for m in members)
    block = (
        f"{begin}\n"
        "outgoing:\n"
        # Residential exits are slower than a datacenter link; the stock 3s
        # timeout turns a working exit into an "engine did not respond".
        "  request_timeout: 10.0\n"
        "  max_request_timeout: 20.0\n"
        "  pool_connections: 100\n"
        "  pool_maxsize: 20\n"
        "  proxies:\n"
        "    all://:\n"
        f"{entries}\n"
        f"{end}\n"
    )
    text = text.rstrip("\n") + "\n" + block
open(path, "w").write(text)
print(f"searxng outgoing proxies: {len(members)} exit(s)" if members else
      "searxng outgoing proxies: NONE configured -- engines will be queried from this host's IP")
PYEOF
chown searxng:searxng "$BASE/settings.yml"
chmod 600 "$BASE/settings.yml"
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
systemctl enable --now searxng
# Always restart, not just enable: on a re-run the unit is already active and
# `enable --now` is a no-op, so a regenerated settings.yml would not be loaded.
systemctl enable searxng
systemctl restart searxng
sleep 6
systemctl is-active searxng
