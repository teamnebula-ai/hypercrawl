# HyperCrawl REST facade on Cloud Run.
#
# The image ships a browser on purpose. HyperCrawl's acquire ladder escalates to
# a real page load when the cheap rungs are blocked, and a slim node image would
# make every one of those escalations fail rather than cost money. Playwright's
# published image is the base because it already carries Chromium plus the
# system libraries it needs, pinned to the same version as the dependency.
FROM mcr.microsoft.com/playwright:v1.49.0-jammy

ENV NODE_ENV=production \
    # Cloud Run sets PORT; the CLI reads HYPERCRAWL_HTTP_PORT. Bridged in the
    # entrypoint rather than here, because PORT is only known at runtime.
    HYPERCRAWL_HTTP_HOST=0.0.0.0 \
    # Chromium is already in the base image; skip the second download.
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PUPPETEER_SKIP_DOWNLOAD=1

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

RUN npm ci --ignore-scripts

COPY . .

# Run as the non-root user the Playwright image already provisions.
USER pwuser

EXPOSE 8080

# `serve --transport http` mounts the tenant-aware REST facade at /v1/* and a
# /health probe. Exec form so the process gets SIGTERM directly and Cloud Run
# can drain it.
CMD ["sh", "-c", "HYPERCRAWL_HTTP_PORT=${PORT:-8080} npx tsx packages/cli/src/index.ts serve --transport http"]
