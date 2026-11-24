# HyperCrawl REST facade on Cloud Run.
#
# The image ships a browser on purpose. HyperCrawl's acquire ladder escalates to
# a real page load when the cheap rungs are blocked, and a slim node image would
# make every one of those escalations fail rather than cost money. Playwright's
# published image is the base because it carries Chromium plus the system
# libraries it needs.
#
# The tag MUST match the playwright version the lockfile resolves, not the one
# package.json asks for. `^1.49.0` resolves to 1.61.1, and a 1.49.0 base made
# every browser rung fail with "Executable doesn't exist at
# /ms-playwright/chromium-1228". The `playwright install` below is the belt to
# that braces: it is a no-op when the tag is right and self-heals when a
# lockfile bump outgrows it.
FROM mcr.microsoft.com/playwright:v1.61.1-jammy

# Cloud Run injects PORT at runtime while the CLI reads HYPERCRAWL_HTTP_PORT, so
# the two are bridged in the entrypoint, not here.
ENV HYPERCRAWL_HTTP_HOST=0.0.0.0

# packages/cli/src/browser-cookies.ts imports node:sqlite at the top level to read
# cookies out of a local browser profile. That is a laptop feature and `serve`
# never exercises it, but the import still resolves at startup and Node 22 gates
# node:sqlite behind this flag, so without it the process dies before binding a
# port. Making that import lazy upstream would remove the need for the flag.
ENV NODE_OPTIONS=--experimental-sqlite

# Chromium ships in the base image, so npm must not fetch its own copy during
# install. The explicit `playwright install` after the install step is what
# reconciles a version drift. The entrypoint gives Puppeteer that same browser;
# authenticated account capture uses Puppeteer and has no separate download.
ENV PUPPETEER_SKIP_DOWNLOAD=1

WORKDIR /app

# Manifests first so a source-only change reuses the dependency layer.
COPY package.json package-lock.json ./
COPY packages/agent/package.json      packages/agent/
COPY packages/bridge/package.json     packages/bridge/
COPY packages/cli/package.json        packages/cli/
COPY packages/core/package.json       packages/core/
COPY packages/db/package.json         packages/db/
COPY packages/hypercrawl-mcp/package.json packages/hypercrawl-mcp/
COPY packages/mcp-server/package.json packages/mcp-server/
COPY packages/platforms/package.json  packages/platforms/
COPY packages/registry/package.json   packages/registry/
COPY packages/shared/package.json     packages/shared/
COPY packages/toolgen/package.json    packages/toolgen/

# Build tools (typescript, esbuild via tsx) live in devDependencies. Production
# serves the compiled CLI bundle, but the image build still needs those tools.
# A CI that intercepts TLS (Vercel CI) drops its public CA bundle into the build
# context as .ci-ca.pem so npm and Playwright can download. The `[m]` pattern lets
# the COPY succeed when the file is absent, and then these steps run as before.
COPY package.json .ci-ca.pe[m] /tmp/ci/
RUN if [ -f /tmp/ci/.ci-ca.pem ]; then \
      export NODE_EXTRA_CA_CERTS=/tmp/ci/.ci-ca.pem NPM_CONFIG_CAFILE=/tmp/ci/.ci-ca.pem; fi; \
    npm ci --ignore-scripts --include=dev

# Reconcile the browser against the version npm actually resolved. Costs
# nothing when the base tag already matches.
RUN if [ -f /tmp/ci/.ci-ca.pem ]; then export NODE_EXTRA_CA_CERTS=/tmp/ci/.ci-ca.pem; fi; \
    npx playwright install chromium; rm -rf /tmp/ci

COPY . .

# Gate the image on a clean typecheck, then emit packages/cli/dist/serve.mjs
# (REVIEW-D). Matches deploy/gcp/vm-startup.sh so Cloud Run and the VM share
# the same compiled entry.
RUN npm run typecheck && npm run build:serve

# Run as the non-root user the Playwright image already provisions.
USER pwuser

EXPOSE 8080

# `serve --transport http` mounts the tenant-aware REST facade at /v1/* and a
# /health probe. Exec form so the process gets SIGTERM directly and Cloud Run
# can drain it.
ENV NODE_ENV=production

# Wrapped in xvfb-run because the acquire ladder deliberately escalates to a
# HEADED browser: headed Chromium is markedly harder to fingerprint as a bot
# than headless, which is the whole point of the escalation. PlaywrightBackend
# says as much at packages/core/src/backend/playwright.ts:29 — "opens a real
# window (under Xvfb on the headless server)". Without an X server those rungs
# die with "launched a headed browser without having a XServer running" and
# every escalation is reported as blocked.
#
# -a picks a free display number so a restart cannot collide with a stale lock.
# Resolve the executable from the installed Playwright version at runtime so a
# lockfile/browser update cannot silently strand Puppeteer's account capture.
CMD ["sh", "-c", "export PUPPETEER_EXECUTABLE_PATH=$(node -p 'require(\"playwright\").chromium.executablePath()'); HYPERCRAWL_HTTP_PORT=${PORT:-8080} xvfb-run -a /usr/bin/node packages/cli/dist/serve.mjs serve --transport http"]
