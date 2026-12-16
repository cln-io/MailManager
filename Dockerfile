# syntax=docker/dockerfile:1
# Two stages: build (dev dependencies, tsc) → runtime (production dependencies only, non-root).
FROM node:26.15.0-alpine@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3 AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# The build copies the web UI's static files (src/ui/public) to dist/ui/public with this script (docs/UI.md).
COPY scripts/copy-ui-assets.mjs ./scripts/copy-ui-assets.mjs
RUN npm run build && npm prune --omit=dev

FROM node:26.15.0-alpine@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3
ARG MAILMANAGER_VERSION=""
ARG MAILMANAGER_GIT_SHA=""
ARG MAILMANAGER_BUILD_DATE=""
ENV NODE_ENV=production \
    MAILMANAGER_VERSION=${MAILMANAGER_VERSION} \
    MAILMANAGER_GIT_SHA=${MAILMANAGER_GIT_SHA} \
    MAILMANAGER_BUILD_DATE=${MAILMANAGER_BUILD_DATE} \
    MAILMANAGER_DB_PATH=/data/mailmanager.db \
    PORT=3000
LABEL org.opencontainers.image.title="mailmanager" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later" \
      org.opencontainers.image.version="${MAILMANAGER_VERSION}" \
      org.opencontainers.image.revision="${MAILMANAGER_GIT_SHA}" \
      org.opencontainers.image.created="${MAILMANAGER_BUILD_DATE}"
WORKDIR /app
COPY --from=build /app/package.json ./
# The licence (AGPL-3.0-or-later) travels with the program.
COPY LICENSE ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# Documentation topics are read at run time by the MCP get_documentation tool (docs/topics/).
COPY docs/topics ./docs/topics
# The CLI (docs/CLI.md) is reachable as `mailmanager` in the container: `docker exec <c> mailmanager status`.
# dist/cli/index.js starts with `#!/usr/bin/env node`; the symlink keeps ESM imports resolving from /app/dist.
RUN chmod 0755 /app/dist/cli/index.js \
 && ln -s /app/dist/cli/index.js /usr/local/bin/mailmanager \
 && mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-3000}/healthz" || exit 1
CMD ["node", "dist/index.js"]
