# syntax=docker/dockerfile:1

# One image, four entrypoints: api, the server (see ARCHITECTURE.md), and the
# operational one-shots migrate, baseline and push-storage.
#
# Build context is the repo root, not this directory: the repo is one Bun
# workspace with one lockfile, the image carries the built client, which the
# API serves, and both read packages/. The repo root's .dockerignore applies.
#
# Bun only installs packages and runs the build scripts. Everything runs on
# Node, and the image that ships has no Bun in it.

FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS bun

FROM node:22-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914 AS node

# Every workspace's manifest, which Bun checks the lockfile against even when
# installing only one of them. Installs skip lifecycle scripts: the root's
# prepare sets up git hooks, and no dependency the cloud uses needs one.
FROM node AS manifests
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /repo
COPY package.json bun.lock bunfig.toml ./
COPY client/package.json client/
COPY servers/cloud/backend/package.json servers/cloud/backend/
COPY servers/local/package.json servers/local/
COPY packages/contract/package.json packages/contract/
COPY packages/server-kit/package.json packages/server-kit/

FROM manifests AS client
RUN bun install --frozen-lockfile --ignore-scripts --filter @parley/client
COPY packages packages
COPY client client
RUN bun run --cwd client build
COPY servers/cloud/backend/scripts/precompressClient.mjs ./
RUN node precompressClient.mjs client/dist/assets

FROM manifests AS builder
RUN bun install --frozen-lockfile --ignore-scripts --filter @parley/cloud
COPY packages packages
COPY servers/cloud/backend servers/cloud/backend
RUN bun run --cwd servers/cloud/backend build

# Production dependencies only. Every one is pure JS, so there is nothing to
# compile and no build toolchain in the final image. The links to the
# workspace's own packages go: their code is already in the server's bundle.
FROM manifests AS deps
RUN bun install --frozen-lockfile --ignore-scripts --production --filter @parley/cloud \
  && rm -rf node_modules/@parley node_modules/.bin \
  && mkdir -p servers/cloud/backend/node_modules

FROM node AS runtime
ENV NODE_ENV=production
# Where the API finds the built client it serves.
ENV CLIENT_DIR=/repo/client-dist

WORKDIR /repo
COPY --from=deps /repo/node_modules ./node_modules
COPY package.json ./

WORKDIR /repo/servers/cloud/backend
COPY servers/cloud/backend/package.json ./
# Packages Bun couldn't hoist, because something else needs another version.
COPY --from=deps /repo/servers/cloud/backend/node_modules ./node_modules
COPY --from=builder /repo/servers/cloud/backend/dist ./dist
# Read by scripts/migrate.ts at runtime, relative to this working directory.
COPY servers/cloud/backend/drizzle ./drizzle
COPY --from=client /repo/client/dist /repo/client-dist

USER node

# Overridden per process:
#   migrate       node dist/migrate.js
#   baseline      node dist/baseline.js
#   push-storage  node dist/push-storage.js
CMD ["node", "dist/api.js"]
