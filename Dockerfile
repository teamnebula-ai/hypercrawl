# HyperCrawl HTTP server (MCP at /mcp, REST facade at /v1/*), multi-stage.
#
#   build      dev dependencies, typecheck, bundle -> packages/cli/dist/serve.mjs
#   prod-deps  production node_modules only (no typescript/vitest/tsx/turbo)
#   runtime    node:22 slim + that node_modules + the bundle + Chromium and its
#              system libraries + Xvfb + tini; runs as a non-root user
#
# The image ships a browser on purpose. HyperCrawl's acquire ladder escalates to
# a real page load when the cheap rungs are blocked, and an image without one
# would make every one of those escalations fail rather than cost money.
#
# The runtime used to be Playwright's published image. That image carries
# Chromium, Firefox, WebKit and their libraries, plus the full source tree and
# dev dependencies we built with. Only Chromium is used, so the runtime now
# installs exactly the Chromium build the lockfile's Playwright resolves
# (`playwright install --with-deps chromium`): the version can never drift from
# the lockfile (the old "Executable doesn't exist at /ms-playwright/chromium-1228"
# failure), and Puppeteer reuses that same binary through the entrypoint.
ARG NODE_IMAGE=node:22-bookworm-slim

# ---------------------------------------------------------------------------
# build
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
# No browser downloads here: the build stage only compiles.
ENV PUPPETEER_SKIP_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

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

# A CI that intercepts TLS drops its public CA bundle into the build context as
# .ci-ca.pem so npm and Playwright can download. The `[m]` pattern lets the COPY
# succeed when the file is absent, and then these steps run as before.
COPY package.json .ci-ca.pe[m] /tmp/ci/
# Build tools (typescript, esbuild via tsx) live in devDependencies.
RUN if [ -f /tmp/ci/.ci-ca.pem ]; then \
      export NODE_EXTRA_CA_CERTS=/tmp/ci/.ci-ca.pem NPM_CONFIG_CAFILE=/tmp/ci/.ci-ca.pem; fi; \
    npm ci --ignore-scripts --include=dev

COPY . .

# Gate the image on a clean typecheck, then emit packages/cli/dist/serve.mjs
# (REVIEW-D). Matches deploy/gcp/vm-startup.sh so Cloud Run and the VM share
# the same compiled entry.
RUN npm run typecheck && npm run build:serve

# ---------------------------------------------------------------------------
# prod-deps: the bundle inlines @hypercrawl/* and leaves npm packages external,
# so the runtime needs production node_modules and nothing else.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/packages/agent/package.json      packages/agent/
COPY --from=build /app/packages/bridge/package.json     packages/bridge/
COPY --from=build /app/packages/cli/package.json        packages/cli/
COPY --from=build /app/packages/core/package.json       packages/core/
COPY --from=build /app/packages/db/package.json         packages/db/
COPY --from=build /app/packages/hypercrawl-mcp/package.json packages/hypercrawl-mcp/
COPY --from=build /app/packages/mcp-server/package.json packages/mcp-server/
COPY --from=build /app/packages/platforms/package.json  packages/platforms/
COPY --from=build /app/packages/registry/package.json   packages/registry/
COPY --from=build /app/packages/shared/package.json     packages/shared/
COPY --from=build /app/packages/toolgen/package.json    packages/toolgen/
COPY package.json .ci-ca.pe[m] /tmp/ci/
# Workspace links point at sources the runtime does not ship; serve.mjs inlines them.
RUN if [ -f /tmp/ci/.ci-ca.pem ]; then \
      export NODE_EXTRA_CA_CERTS=/tmp/ci/.ci-ca.pem NPM_CONFIG_CAFILE=/tmp/ci/.ci-ca.pem; fi; \
    npm ci --ignore-scripts --omit=dev \
    && rm -rf node_modules/@hypercrawl node_modules/hypercrawl-mcp \
    && npm cache clean --force && rm -rf /tmp/ci

# ---------------------------------------------------------------------------
# runtime
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app

# Cloud Run injects PORT at runtime while the CLI reads HYPERCRAWL_HTTP_PORT, so
# the two are bridged in the entrypoint, not here.
ENV HYPERCRAWL_HTTP_HOST=0.0.0.0 \
    NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PUPPETEER_SKIP_DOWNLOAD=1
# packages/cli/src/browser-cookies.ts loads node:sqlite lazily (only when reading a
# local browser profile, a laptop feature `serve` never exercises). The flag keeps
# that feature working on Node 22 releases that gate node:sqlite behind it.
ENV NODE_OPTIONS=--experimental-sqlite

COPY --from=prod-deps /app/package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/packages ./packages

# Chromium (only) and the system libraries it needs, from the Playwright version
# the lockfile resolved; Xvfb for the headed rungs; tini as PID 1.
COPY package.json .ci-ca.pe[m] /tmp/ci/
RUN if [ -f /tmp/ci/.ci-ca.pem ]; then export NODE_EXTRA_CA_CERTS=/tmp/ci/.ci-ca.pem; fi; \
    apt-get update \
    && apt-get install -y --no-install-recommends tini xvfb xauth ca-certificates \
    && node_modules/.bin/playwright install --with-deps chromium \
    && chmod -R a+rX /ms-playwright \
    && apt-get clean && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /root/.cache /root/.npm /tmp/ci /tmp/*

COPY --from=build /app/packages/cli/dist/serve.mjs packages/cli/dist/serve.mjs
# Office documents parse in a worker thread that imports this entry from next to serve.mjs.
COPY --from=build /app/packages/cli/dist/office-parse.mjs packages/cli/dist/office-parse.mjs
COPY deploy/docker-entrypoint.sh deploy/docker-entrypoint.sh

# Non-root runtime user (the Playwright base used to provide pwuser).
RUN groupadd --system --gid 10001 hypercrawl \
    && useradd --system --uid 10001 --gid hypercrawl --create-home --home-dir /home/hypercrawl hypercrawl \
    && chmod 0755 /app/deploy/docker-entrypoint.sh
USER hypercrawl

EXPOSE 8080

# Liveness for plain Docker / Compose. Cloud Run and Kubernetes use their own
# probes: GET /healthz (liveness, constant) and GET /health (readiness, 503 when
# a critical subsystem is down).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||process.env.HYPERCRAWL_HTTP_PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

# Signal path: tini (PID 1) -> docker-entrypoint.sh, which starts Xvfb in the
# background, exports PUPPETEER_EXECUTABLE_PATH and the port, then `exec`s Node.
# Node is therefore tini's direct child and gets SIGTERM, so the serve drain runs
# (in-flight requests finish, browsers close, session ownership is released) and
# Cloud Run / `docker stop` shut it down cleanly.
#
# Xvfb is needed because the acquire ladder deliberately escalates to a HEADED
# browser: headed Chromium is markedly harder to fingerprint as a bot than
# headless. Without an X server those rungs die with "launched a headed browser
# without having a XServer running" and every escalation is reported as blocked.
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/tini", "--", "/app/deploy/docker-entrypoint.sh"]
CMD ["node", "packages/cli/dist/serve.mjs", "serve", "--transport", "http"]
