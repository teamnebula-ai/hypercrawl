#!/usr/bin/env bash
# Recover a GCE guest NIC that has lost DHCP/metadata reachability. Run as root.
set -euo pipefail

INTERFACE="${HYPERCRAWL_NETWORK_INTERFACE:-ens4}"
STATE_DIR=/run/hypercrawl-network-watchdog
mkdir -p "$STATE_DIR"

healthy() {
  ip -4 -o addr show dev "$INTERFACE" 2>/dev/null | grep -q ' inet ' &&
    curl -fsS --max-time 4 -o /dev/null -H 'Metadata-Flavor: Google' \
      http://169.254.169.254/computeMetadata/v1/instance/id
}

if healthy; then
  printf '0\n' > "$STATE_DIR/misses"
  echo "HyperCrawl guest network healthy"
  exit 0
fi

misses=0
if [[ -f "$STATE_DIR/misses" ]]; then
  read -r misses < "$STATE_DIR/misses" || misses=0
fi
[[ "$misses" =~ ^[0-9]+$ ]] || misses=0
misses=$((misses + 1))
printf '%s\n' "$misses" > "$STATE_DIR/misses"
echo "HyperCrawl guest network failed probe $misses on $INTERFACE"
(( misses >= 2 )) || exit 0

now=$(date +%s)
last=0
if [[ -f "$STATE_DIR/last-restart" ]]; then
  read -r last < "$STATE_DIR/last-restart" || last=0
fi
[[ "$last" =~ ^[0-9]+$ ]] || last=0
if (( now - last < 600 )); then
  echo "Network repair on 10-minute cooldown"
  exit 0
fi

printf '%s\n' "$now" > "$STATE_DIR/last-restart"
echo "Restarting systemd-networkd after two failed guest-network probes"
systemctl restart systemd-networkd
networkctl renew "$INTERFACE" || true
sleep 5
if healthy; then
  printf '0\n' > "$STATE_DIR/misses"
  echo "HyperCrawl guest network recovered"
  exit 0
fi
echo "Guest network still unhealthy; external uptime monitor will alert Ops" >&2
exit 1
