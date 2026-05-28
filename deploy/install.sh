#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="${REPO_DIR:-$HOME/hypercrawl}"
ENV_DIR="$HOME/.config/hypercrawl"
ENV_FILE="$ENV_DIR/env"
SYSTEMD_DIR="$HOME/.config/systemd/user"

[ -d "$REPO_DIR" ] || { echo "expected repo at $REPO_DIR — clone teamnebula-ai/hypercrawl first" >&2; exit 1; }

mkdir -p "$ENV_DIR" "$SYSTEMD_DIR"
if [ ! -f "$ENV_FILE" ]; then
  cp "$REPO_DIR/deploy/.env.example" "$ENV_FILE"
  echo "seeded $ENV_FILE — edit it to set ANTHROPIC_API_KEY before starting"
fi
chmod 600 "$ENV_FILE"

cp "$REPO_DIR/deploy/hypercrawl.service" "$SYSTEMD_DIR/hypercrawl.service"

( cd "$REPO_DIR" && npm install && npx playwright install chromium )

systemctl --user daemon-reload
systemctl --user enable --now hypercrawl.service
systemctl --user status --no-pager hypercrawl.service | head -10
