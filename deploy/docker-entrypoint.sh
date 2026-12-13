#!/bin/sh
# Container entrypoint. Runs under tini (PID 1), which forwards SIGTERM to the
# process this script execs, so Node receives it directly and the serve drain
# (finish in-flight requests, close browsers) runs before the container stops.
#
# The old `sh -c '... xvfb-run node ...'` CMD left sh and xvfb-run between the
# signal and Node; neither forwarded SIGTERM, so the drain never ran.
set -eu

# Puppeteer launches the Chromium the installed Playwright version resolved, so a
# lockfile/browser update cannot strand account capture.
if [ -z "${PUPPETEER_EXECUTABLE_PATH:-}" ]; then
  PUPPETEER_EXECUTABLE_PATH="$(node -p 'require("playwright").chromium.executablePath()')"
  export PUPPETEER_EXECUTABLE_PATH
fi

# Cloud Run injects PORT; the CLI reads HYPERCRAWL_HTTP_PORT.
HYPERCRAWL_HTTP_PORT="${PORT:-${HYPERCRAWL_HTTP_PORT:-8080}}"
export HYPERCRAWL_HTTP_PORT

# The acquire ladder escalates to a HEADED browser (harder to fingerprint than
# headless), which needs an X server. Start Xvfb in the background on a free
# display; it is not in the signal path, and tini reaps it when Node exits.
if [ -z "${DISPLAY:-}" ] && command -v Xvfb >/dev/null 2>&1; then
  n=99
  while [ -e "/tmp/.X${n}-lock" ] || [ -e "/tmp/.X11-unix/X${n}" ]; do n=$((n + 1)); done
  Xvfb ":${n}" -screen 0 1920x1080x24 -nolisten tcp >/dev/null 2>&1 &
  DISPLAY=":${n}"
  export DISPLAY
  i=0
  while [ ! -e "/tmp/.X11-unix/X${n}" ] && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
fi

exec "$@"
