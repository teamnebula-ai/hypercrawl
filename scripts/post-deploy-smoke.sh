#!/usr/bin/env bash
# Smoke the #230 / REVIEW-D contracts against a running HyperCrawl HTTP base.
# Usage: BASE_URL=https://… ./scripts/post-deploy-smoke.sh
# Optional: AUTH="Authorization: Bearer hc_…" for authenticated /v1/crawl.
set -euo pipefail

BASE_URL="${BASE_URL:?set BASE_URL to the HyperCrawl HTTP origin}"
AUTH_HEADER=()
if [[ -n "${AUTH:-}" ]]; then
  AUTH_HEADER=(-H "$AUTH")
fi

echo "==> healthz"
curl -fsS "$BASE_URL/healthz" | tee /tmp/hc-healthz.json
grep -q '"ok":true\|"status":"alive"' /tmp/hc-healthz.json

echo "==> crawl lincoln (expect BLOCKED_403 body envelope, not Access Denied markdown)"
code=$(curl -sS -o /tmp/hc-lincoln.json -w '%{http_code}' \
  "${AUTH_HEADER[@]}" -H 'content-type: application/json' \
  -d '{"url":"https://www.lincolnelectric.com/en-us/company"}' \
  "$BASE_URL/v1/crawl" || true)
echo "HTTP $code"
cat /tmp/hc-lincoln.json
if grep -qi 'BLOCKED_403\|access-denied / WAF' /tmp/hc-lincoln.json; then
  echo "OK: WAF denial classified"
elif grep -qi 'Access Denied' /tmp/hc-lincoln.json && ! grep -qi 'BLOCKED_403' /tmp/hc-lincoln.json; then
  echo "FAIL: Access Denied still returned as content — image not updated?" >&2
  exit 1
fi

echo "==> public crawl graco (expect markdown after JSD false-positive fix)"
code=$(curl -sS -o /tmp/hc-graco.json -w '%{http_code}' \
  "${AUTH_HEADER[@]}" -H 'content-type: application/json' \
  -d '{"url":"https://www.graco.com/us/en/about-graco.html"}' \
  "$BASE_URL/v1/crawl/public" || true)
echo "HTTP $code"
head -c 400 /tmp/hc-graco.json; echo
if grep -qi 'WORLDWIDE LEADERS\|About Graco\|fluid handling' /tmp/hc-graco.json; then
  echo "OK: Graco public content"
elif grep -qi 'BLOCKED' /tmp/hc-graco.json; then
  echo "WARN: Graco still BLOCKED — confirm release includes escalate.ts JSD fix" >&2
fi

echo "==> crawl prospeo with default wait"
code=$(curl -sS -o /tmp/hc-prospeo.json -w '%{http_code}' \
  "${AUTH_HEADER[@]}" -H 'content-type: application/json' \
  -d '{"url":"https://prospeo.io/pricing"}' \
  "$BASE_URL/v1/crawl" || true)
echo "HTTP $code"
if grep -qi 'pricing\|Dominate your market\|CREDITS' /tmp/hc-prospeo.json; then
  echo "OK: Prospeo pricing markdown"
else
  echo "WARN: Prospeo unexpected; see /tmp/hc-prospeo.json" >&2
fi

echo "smoke complete"
