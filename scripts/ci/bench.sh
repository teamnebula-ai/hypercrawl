#!/bin/sh
# CI bench task: run the offline benchmark (no network, browser, Docker or
# database) and fail on any regression against the committed bench/baseline.json.
# BENCH_LIVE is forced off so the live suite never runs in CI.
set -eu
cd "$(git rev-parse --show-toplevel)"
BENCH_LIVE=0 npm run bench -- --label ci --gate
