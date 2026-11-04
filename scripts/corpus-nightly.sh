#!/usr/bin/env bash
# Nightly live corpus for GitHub #230 — run on hypercrawl-vm, NOT in PR CI.
# Hits POST /v1/crawl for each frozen domain and fails below the pass floors.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CORPUS="$ROOT/packages/core/src/__tests__/corpus.json"
BASE_URL="${HYPERCRAWL_CORPUS_BASE_URL:-https://127.0.0.1:8787}"
TOKEN="${HYPERCRAWL_API_KEY:-${HYPERCRAWL_FIREBASE_ID_TOKEN:-}}"

if [[ ! -f "$CORPUS" ]]; then
  echo "missing corpus: $CORPUS" >&2
  exit 2
fi

if [[ -z "$TOKEN" ]]; then
  echo "set HYPERCRAWL_API_KEY or HYPERCRAWL_FIREBASE_ID_TOKEN for authenticated /v1/crawl" >&2
  exit 2
fi

python3 - "$CORPUS" "$BASE_URL" "$TOKEN" <<'PY'
import json, os, sys, time, urllib.request

corpus_path, base, token = sys.argv[1], sys.argv[2].rstrip("/"), sys.argv[3]
data = json.load(open(corpus_path))
entries = data["entries"]
ok = 0
empty_success = 0
latencies = []

for e in entries:
    url = e["url"]
    body = json.dumps({"url": url, "format": "markdown"}).encode()
    req = urllib.request.Request(
        base + "/v1/crawl",
        data=body,
        headers={
            "content-type": "application/json",
            "authorization": f"Bearer {token}",
        },
        method="POST",
    )
    t0 = time.time()
    try:
        # Escalate (direct → residential → unlocker) routinely exceeds 60–90s on
        # Akamai/AEM hosts; Lincoln unlocker alone can land ~120–130s. 180s stays
        # under Cloud Run's 300s request budget while avoiding false client
        # timeouts; the service still returns its own TIMEOUT envelope rather
        # than hanging forever (#230 hang budget).
        with urllib.request.urlopen(req, timeout=180) as res:
            payload = json.loads(res.read().decode())
            ms = (time.time() - t0) * 1000
            latencies.append(ms)
            md = (payload.get("markdown") or "")
            video = payload.get("video") or {}
            usable = len(md.strip()) >= 200 or bool(video.get("transcript")) or int(video.get("frameCount") or 0) > 0
            if payload.get("blocked") and not usable:
                print(f"FAIL {e['domain']}: blocked {payload.get('code')} {payload.get('error')}")
            elif not usable:
                empty_success += 1
                print(f"EMPTY {e['domain']}: silent/near-empty success")
            else:
                ok += 1
                print(f"OK   {e['domain']}: {int(ms)}ms chars={len(md)}")
    except Exception as err:
        ms = (time.time() - t0) * 1000
        latencies.append(ms)
        print(f"ERR  {e['domain']}: {err}")

print(f"pass={ok}/20 empty_success={empty_success} p95≈{sorted(latencies)[int(0.95*(len(latencies)-1))] if latencies else 0:.0f}ms")
# Floors from #230: ≥16/20 crawl, zero silent empties.
sys.exit(0 if ok >= 16 and empty_success == 0 else 1)
PY
