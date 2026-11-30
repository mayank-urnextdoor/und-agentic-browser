# syntax=docker/dockerfile:1.7
# und-agentic-browser: `und serve` (CDP endpoint) by default; any und command works.
#
#   docker build -t und-agentic-browser .
#   docker run --rm -p 9222:9222 -e UND_SERVE_TOKEN=$(openssl rand -hex 24) und-agentic-browser
#   docker run --rm -p 8931:8931 -e UND_MCP_TOKEN=$(openssl rand -hex 24) und-agentic-browser mcp --http --host 0.0.0.0
#
# tini runs as PID 1: it forwards signals and reaps the Chromium helper processes that would
# otherwise linger as zombies (Node is not an init process).
#
# No secrets are baked in: the serve token comes from the environment at run time.

# Pinned by digest (multi-arch index of node:22-slim as of 2026-12-01) so a re-tagged or
# compromised upstream image cannot change what we build on; Dependabot proposes updates.
# Override with --build-arg NODE_IMAGE=... if you need another base.
ARG NODE_IMAGE=node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

# ---- build: compile TypeScript, then keep production dependencies only ----
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

# ---- runtime: Node + Playwright's Chromium and its system libraries, non-root ----
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    UND_SERVE_HOST=0.0.0.0 \
    UND_SERVE_PORT=9222 \
    UND_CACHE_DIR=/home/und/.cache/und \
    UND_IDENTITY_DIR=/home/und/.config/und/identity
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json LICENSE README.md ./
# Chromium build matching the bundled playwright-core, plus its apt dependencies, and tini (needs root).
RUN node node_modules/playwright-core/cli.js install --with-deps chromium \
 && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/* /root/.npm /tmp/* \
 && groupadd --system und && useradd --system --gid und --create-home --home-dir /home/und und \
 && chmod -R a+rX /ms-playwright
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/und-entrypoint
COPY docker/healthcheck.mjs /app/docker/healthcheck.mjs
USER und
# 9222: und serve (CDP). 8931: und mcp --http.
EXPOSE 9222 8931
# Mode-aware: /healthz for serve, an HTTP answer from /mcp for mcp --http, nothing to probe otherwise.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["node", "/app/docker/healthcheck.mjs"]
ENTRYPOINT ["/usr/bin/tini", "--", "und-entrypoint"]
CMD ["serve"]
