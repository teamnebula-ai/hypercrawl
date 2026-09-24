#!/usr/bin/env bash
# Verify the complete HyperCrawl request path, including proxy egress.
#
# Required environment:
#   HYPERCRAWL_URL       REST origin including /v1
#   HYPERCRAWL_REST_TOKEN REST bearer token
# Optional:
#   HYPERCRAWL_PROBE_URL URL used for the egress check (default: api.ipify.org)
set -euo pipefail

: "${HYPERCRAWL_URL:?HYPERCRAWL_URL is required}"
: "${HYPERCRAWL_REST_TOKEN:?HYPERCRAWL_REST_TOKEN is required}"
PROBE_URL="${HYPERCRAWL_PROBE_URL:-https://api.ipify.org?format=json}"

health="$(curl --fail-with-body --silent --show-error --max-time 20 \
  -H "Authorization: Bearer ${HYPERCRAWL_REST_TOKEN}" \
  "${HYPERCRAWL_URL%/}/health")"
healthz="$(curl --fail-with-body --silent --show-error --max-time 20 \
  "${HYPERCRAWL_URL%/}/healthz")"

crawl="$(curl --fail-with-body --silent --show-error --max-time 120 \
  -H "Authorization: Bearer ${HYPERCRAWL_REST_TOKEN}" \
  -H 'content-type: application/json' \
  -d "$(PROBE_URL="$PROBE_URL" python3 -c 'import json,os; print(json.dumps({"url":os.environ["PROBE_URL"]}))')" \
  "${HYPERCRAWL_URL%/}/crawl")"

read -r direct_ip proxy_ip < <(python3 - "$crawl" <<'PY'
import json
import re
import sys
import urllib.request

crawl = json.loads(sys.argv[1])
text = json.dumps(crawl)
match = re.search(r'"ip"\s*:\s*"([0-9a-fA-F:.]+)', text)
if not match:
    raise SystemExit("crawl response did not contain an egress IP")
with urllib.request.urlopen("https://api.ipify.org?format=json", timeout=15) as response:
    direct = json.load(response)["ip"]
print(direct, match.group(1))
PY
)

if [[ "${direct_ip}" == "${proxy_ip}" ]]; then
  echo "proxy_bypass: direct=${direct_ip} crawl=${proxy_ip}" >&2
  exit 1
fi

printf 'health=ok healthz=ok crawl=ok proxy_split=yes\n'
