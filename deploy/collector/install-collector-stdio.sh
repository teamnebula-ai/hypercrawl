#!/usr/bin/env bash
set -euo pipefail
if [ "$#" != 1 ] || [ ! -d "$1/scripts" ] || [ ! -f "$1/.mcp.json" ]; then
  echo "Usage: install-collector-stdio.sh /absolute/path/to/hypercrawl/plugin-source" >&2
  exit 1
fi
HC_NODE_PATH="$(command -v node)"
exec "$HC_NODE_PATH" "$(dirname -- "$0")/package-collector-plugin.mjs" "$1"
