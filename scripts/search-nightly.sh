#!/usr/bin/env bash
# Nightly live search floor for GitHub #230 — run on hypercrawl-vm, NOT in PR CI.
# Hits POST /v1/search for each sample_search_queries entry; fails unless 5/5 have ≥5 results.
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
  echo "set HYPERCRAWL_API_KEY or HYPERCRAWL_FIREBASE_ID_TOKEN for authenticated /v1/search" >&2
  exit 2
fi

python3 - "$CORPUS" "$BASE_URL" "$TOKEN" <<'PY'
import json, sys, time, urllib.request

corpus_path, base, token = sys.argv[1], sys.argv[2].rstrip("/"), sys.argv[3]
queries = json.load(open(corpus_path)).get("sample_search_queries") or []
if len(queries) != 5:
    print(f"ERR corpus must commit exactly 5 sample_search_queries, got {len(queries)}")
    sys.exit(2)

ok = 0
latencies = []

for q in queries:
    body = json.dumps({"query": q, "maxResults": 10}).encode()
    req = urllib.request.Request(
        base + "/v1/search",
        data=body,
        headers={
            "content-type": "application/json",
            "authorization": f"Bearer {token}",
        },
        method="POST",
    )
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=120) as res:
            payload = json.loads(res.read().decode())
            ms = (time.time() - t0) * 1000
            latencies.append(ms)
            results = payload.get("results")
            if results is None:
                results = payload.get("items") or []
            n = len(results) if isinstance(results, list) else 0
            if n >= 5:
                ok += 1
                print(f"OK   n={n} {int(ms)}ms q={q!r}")
            else:
                print(f"FAIL n={n} {int(ms)}ms q={q!r} keys={sorted(payload.keys())}")
    except Exception as err:
        ms = (time.time() - t0) * 1000
        latencies.append(ms)
        print(f"ERR  {int(ms)}ms q={q!r}: {err}")

p95 = sorted(latencies)[int(0.95 * (len(latencies) - 1))] if latencies else 0
print(f"search_pass={ok}/5 p95≈{p95:.0f}ms")
# Floors from #230 AC6: ≥5 results each for 5 of 5 sample queries.
sys.exit(0 if ok == 5 else 1)
PY
