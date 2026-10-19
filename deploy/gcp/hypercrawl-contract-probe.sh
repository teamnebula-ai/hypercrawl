#!/usr/bin/env bash
# Verify the complete HyperCrawl request path, including proxy egress.
#
# Required environment:
#   HYPERCRAWL_URL       REST origin including /v1
#   HYPERCRAWL_REST_TOKEN tenant API key for /v1 (hc_...)
# Optional:
#   HYPERCRAWL_PROBE_URL URL used for the egress check (default: api.ipify.org)
# Run this on the HyperCrawl VM: its direct egress is the comparison baseline.
set -euo pipefail

: "${HYPERCRAWL_URL:?HYPERCRAWL_URL is required}"
: "${HYPERCRAWL_REST_TOKEN:?HYPERCRAWL_REST_TOKEN is required}"
[[ "$HYPERCRAWL_REST_TOKEN" == hc_* ]] || { echo "HYPERCRAWL_REST_TOKEN must be a tenant API key for /v1" >&2; exit 1; }
PROBE_URL="${HYPERCRAWL_PROBE_URL:-https://api.ipify.org?format=json}"

# Read authorization headers from stdin to keep the tenant key out of process arguments.
health="$(curl --fail-with-body --silent --show-error --max-time 20 \
  -H @- \
  "${HYPERCRAWL_URL%/}/health" <<< "Authorization: Bearer ${HYPERCRAWL_REST_TOKEN}")"
healthz="$(curl --fail-with-body --silent --show-error --max-time 20 \
  "${HYPERCRAWL_URL%/}/healthz")"

python3 - "$health" "$healthz" <<'PY'
import json
import sys

for name, body in (("health", sys.argv[1]), ("healthz", sys.argv[2])):
    try:
        payload = json.loads(body)
    except json.JSONDecodeError:
        raise SystemExit(f"{name} response was not valid JSON")
    if not isinstance(payload, dict) or payload.get("ok") is not True:
        raise SystemExit(f"{name} response did not report ok=true")
PY

crawl="$(curl --fail-with-body --silent --show-error --max-time 120 \
  -H @- \
  -H 'content-type: application/json' \
  -d "$(PROBE_URL="$PROBE_URL" python3 -c 'import json,os; print(json.dumps({"url":os.environ["PROBE_URL"]}))')" \
  "${HYPERCRAWL_URL%/}/crawl" <<< "Authorization: Bearer ${HYPERCRAWL_REST_TOKEN}")"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
python3 "${SCRIPT_DIR}/contract_probe_egress.py" "$crawl" >/dev/null

printf 'health=ok healthz=ok crawl=ok proxy_split=yes\n'
