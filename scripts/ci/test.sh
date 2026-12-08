#!/bin/sh
# CI test task. Runs the same checks Crow ran, inside node:22-bookworm:
# Node 22 because better-sqlite3's prebuilt binary targets its ABI, and Debian
# because Playwright installs Chromium's system libraries with apt. The Docker
# socket is mounted so testcontainers can start Postgres. vercel-ci-docker-run
# makes the container trust the CI runner's certificate authority, if it sets one.
set -eu
repo=$(git rev-parse --show-toplevel)
exec vercel-ci-docker-run --rm --init --ipc=host \
  --volume "$repo:$repo" --workdir "$repo" \
  --volume /var/run/docker.sock:/var/run/docker.sock \
  --env CI=true \
  --env HYPERCRAWL_BROWSER_NOSANDBOX=1 \
  --env TESTCONTAINERS_RYUK_DISABLED=true \
  node:22-bookworm sh -euc '
    apt-get update -qq && apt-get install -y -qq --no-install-recommends zsh >/dev/null
    npm ci --no-audit --no-fund
    npx playwright install --with-deps chromium
    python3 -m unittest discover -s tests -p "test_*.py"
    python3 -m unittest discover -s deploy/neb-llm-shim -p "test_*.py"
    npx vitest run
    python3 -m unittest discover -s deploy/searxng -p "test_*.py"
    bash -n deploy/searxng/install.sh
  '
