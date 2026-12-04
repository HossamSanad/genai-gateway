# syntax=docker/dockerfile:1
#
# genai-gateway server image.
#
#   docker build --build-arg GIT_COMMIT="$(git rev-parse HEAD)" --build-arg VERSION=0.1.0 -t genai-gateway .
#   docker run --rm --read-only -p 8080:8080 \
#     -v "$PWD/gateway.config.example.yaml:/etc/genai-gateway/gateway.config.yaml:ro" genai-gateway
#
# Stages: manifests (package.json files only, for layer caching) -> build (all deps, compile) and
# prod-deps (server runtime deps only) -> runtime (distroless).
#
# Base images are pinned by digest; the tag is kept for readability and for Dependabot, which
# updates tag and digest together.
#
# Runtime base: gcr.io/distroless/nodejs22-debian13:nonroot. Chosen because it contains the Node.js
# runtime, CA certificates, tzdata and glibc and nothing else: no shell, no package manager, no
# coreutils, so a compromised process has no tooling to live off and the image has a very small CVE
# surface. It runs as UID/GID 65532 ("nonroot") by default. Alternatives considered: node:22-slim
# (ships a shell, apt and npm, a few hundred more packages to patch) and Chainguard's node image
# (comparable, but only the latest tag is freely pullable, so pinning a Node 22 line is harder).
# The build stages use the matching Debian release (trixie).
#
# Multi-platform builds: the build stages run on the BUILDER's platform ($BUILDPLATFORM) and only
# the runtime stage, which has no RUN step, is per target platform. Compiled JavaScript and a
# dependency tree without native addons are the same on every architecture, so an arm64 image is
# assembled from the same files as the amd64 one without emulating `npm ci` under QEMU. The
# prod-deps stage fails the build if a native addon ever appears, because it would be built for
# the wrong architecture.

# Images are written out in FROM lines (not ARGs) so Dependabot can see and bump them.
FROM --platform=$BUILDPLATFORM node:22.23.5-trixie-slim@sha256:f0960f8dc047f358e3fb428f36ccba21732194fa5f0cac849f401e63e62fb9e6 AS node-build

# --- manifests: every workspace's package.json and nothing else ------------------------------------
# `npm ci` needs every workspace listed in the lockfile to be present, so all manifests are copied
# (packages/* may hold more than the server, e.g. an SDK). Copying them through this stage means
# the dependency layers below are rebuilt only when a manifest or the lockfile changes, not on
# every source edit.
FROM node-build AS manifests
WORKDIR /src
COPY packages ./packages
RUN find packages -mindepth 2 -maxdepth 2 ! -name package.json -exec rm -rf {} +

# --- build: install everything, compile the server ------------------------------------------------
FROM node-build AS build
WORKDIR /src
ENV npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
COPY package.json package-lock.json tsconfig.base.json ./
COPY --from=manifests /src/packages ./packages
# --ignore-scripts: no dependency install scripts run during the build (supply-chain hardening);
# nothing in the tree needs one to compile the server.
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm ci --ignore-scripts
COPY packages ./packages
# VERSION (e.g. from the release tag) is stamped into the server manifest, which is where
# gateway_build_info{version} is read from at runtime. Empty keeps the committed version.
ARG VERSION=""
RUN if [ -n "$VERSION" ]; then \
      npm pkg set version="${VERSION#v}" --workspace @genai-gateway/server; \
    fi \
 && npm run build --workspace @genai-gateway/server

# --- prod-deps: runtime dependencies of the server workspace only ---------------------------------
FROM node-build AS prod-deps
WORKDIR /src
ENV npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
COPY package.json package-lock.json ./
COPY --from=manifests /src/packages ./packages
# --workspace limits the install to the server's dependency tree, so other workspaces' (and the
# root's) dependencies never reach the image; --omit=dev drops vitest, typescript and friends.
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm ci --omit=dev --ignore-scripts --workspace @genai-gateway/server \
 && rm -rf node_modules/.bin node_modules/.package-lock.json \
 && native=$(find node_modules \( -name '*.node' -o -name binding.gyp \) -print) \
 && if [ -n "$native" ]; then \
      echo "native addons would be built for the wrong platform (see the header):" >&2; \
      echo "$native" >&2; exit 1; \
    fi

# --- runtime ---------------------------------------------------------------------------------------
FROM gcr.io/distroless/nodejs22-debian13:nonroot@sha256:c73ddeb03e1dc2d579aa111c83d6699c6b8b487e35c0c631d4a3a20229fc25ee AS runtime

ARG GIT_COMMIT=""
ARG VERSION=""
ARG BUILD_DATE=""

LABEL org.opencontainers.image.title="genai-gateway" \
      org.opencontainers.image.description="Self-hosted multi-provider LLM gateway" \
      org.opencontainers.image.source="https://github.com/HossamSanad/genai-gateway" \
      org.opencontainers.image.url="https://github.com/HossamSanad/genai-gateway" \
      org.opencontainers.image.vendor="HossamSanad" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.base.name="gcr.io/distroless/nodejs22-debian13:nonroot" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${GIT_COMMIT}" \
      org.opencontainers.image.created="${BUILD_DATE}"

WORKDIR /app
# Root-owned and read-only for the runtime user: the process can execute the code but not modify
# it. Nothing is written at runtime (logs go to stdout), so the container runs with a read-only
# root filesystem and needs no writable volume.
COPY --from=prod-deps --chown=0:0 /src/node_modules ./node_modules
COPY --from=build --chown=0:0 /src/packages/gateway/package.json ./packages/gateway/package.json
COPY --from=build --chown=0:0 /src/packages/gateway/dist ./packages/gateway/dist
COPY --chown=0:0 deploy/docker/healthcheck.mjs ./healthcheck.mjs

# GIT_COMMIT becomes gateway_build_info{revision} (only if it looks like a commit hash).
ENV NODE_ENV=production \
    GIT_COMMIT=${GIT_COMMIT} \
    GATEWAY_CONFIG=/etc/genai-gateway/gateway.config.yaml

# Numeric UID so Kubernetes' runAsNonRoot can verify it without resolving a user name.
USER 65532:65532
EXPOSE 8080 9090

# Docker / compose health status only (Kubernetes ignores HEALTHCHECK and uses its own probes).
# There is no shell or curl, so the check is a tiny Node script; it probes /readyz on
# HEALTHCHECK_URL (default http://127.0.0.1:8080/readyz; point it at the admin port when
# server.adminPort is set).
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["/nodejs/bin/node", "/app/healthcheck.mjs"]

# Exec form with node itself as PID 1 (the base image's ENTRYPOINT is /nodejs/bin/node): no npm or
# shell wrapper swallows SIGTERM, so the gateway's own handler runs its graceful drain. Node needs
# no init process here: it spawns no children, so there are no zombies to reap, and it installs
# explicit SIGTERM/SIGINT handlers (PID 1 gets no default signal dispositions).
ENTRYPOINT ["/nodejs/bin/node"]
CMD ["/app/packages/gateway/dist/index.js"]
