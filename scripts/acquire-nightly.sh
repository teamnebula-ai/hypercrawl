#!/usr/bin/env bash
# Nightly live acquire floor for GitHub #230 — run on hypercrawl-vm, NOT in PR CI.
# Hits POST /v1/acquire intent=data for each frozen domain; fails below ≥14/20.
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
  echo "set HYPERCRAWL_API_KEY or HYPERCRAWL_FIREBASE_ID_TOKEN for authenticated /v1/acquire" >&2
  exit 2
fi

python3 - "$CORPUS" "$BASE_URL" "$TOKEN" <<'PY'
import json, sys, time, urllib.request
sys.stdout.reconfigure(line_buffering=True)

corpus_path, base, token = sys.argv[1], sys.argv[2].rstrip("/"), sys.argv[3]
entries = json.load(open(corpus_path))["entries"]
ok = 0
empty_success = 0
latencies = []


def structured_ok(payload: dict, expect_fields: list[str]) -> tuple[bool, str]:
    """AC3: structured data — non-empty dict/list (agent JSON or hydration records)."""
    data = payload.get("data")
    if payload.get("blocked"):
        return False, "blocked"
    if data is None or data == {} or data == [] or data == "":
        return False, "empty"
    if not isinstance(data, (dict, list)):
        return False, f"type={type(data).__name__}"
    blob = json.dumps(data, ensure_ascii=False).lower()
    if len(blob) < 40:
        return False, "tiny"
    md = (payload.get("markdown") or "").lower()
    hits = sum(1 for f in expect_fields if f.lower() in blob or f.lower() in md)
    # Prefer expect_fields; accept rich hydration/agent payloads otherwise.
    if hits >= 1 or len(blob) >= 200:
        return True, "ok"
    return False, "no_fields"


for e in entries:
    body = json.dumps({"url": e["url"], "intent": "data"}).encode()
    req = urllib.request.Request(
        base + "/v1/acquire",
        data=body,
        headers={
            "content-type": "application/json",
            "authorization": f"Bearer {token}",
        },
        method="POST",
    )
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=180) as res:
            payload = json.loads(res.read().decode())
            ms = (time.time() - t0) * 1000
            latencies.append(ms)
            data = payload.get("data")
            good, reason = structured_ok(payload, e.get("expect_fields") or [])
            if good:
                ok += 1
                shape = (
                    f"dict_keys={len(data)}"
                    if isinstance(data, dict)
                    else f"list_n={len(data)}"
                    if isinstance(data, list)
                    else type(data).__name__
                )
                print(f"OK   {e['domain']}: {int(ms)}ms {shape} via={payload.get('via')}")
            elif reason == "empty":
                empty_success += 1
                print(f"EMPTY {e['domain']}: silent/near-empty acquire success")
            else:
                print(
                    f"FAIL {e['domain']}: reason={reason} blocked={payload.get('blocked')} "
                    f"code={payload.get('code')} via={payload.get('via')} "
                    f"err={(payload.get('error') or '')[:80]}"
                )
    except Exception as err:
        ms = (time.time() - t0) * 1000
        latencies.append(ms)
        print(f"ERR  {e['domain']}: {err}")

p95 = sorted(latencies)[int(0.95 * (len(latencies) - 1))] if latencies else 0
print(f"acquire_pass={ok}/20 empty_success={empty_success} p95≈{p95:.0f}ms")
# Floors from #230 AC3: ≥14/20 structured data, zero silent empties.
sys.exit(0 if ok >= 14 and empty_success == 0 else 1)
PY
