# syntax=docker/dockerfile:1.7
# Generic runtime image for every FlowGate Node workspace (front-api, flow-controller, admin-api, db-migrate).
# Build from the repository root:
#   docker build -f infra/docker/node-service.Dockerfile --build-arg SERVICE_DIR=services/front-api \
#     --build-arg PORT=8080 --build-arg PORT_ENV=FRONT_PORT --build-arg HEALTH_PATH=/readyz -t flowgate/front-api .
# Bundle-only runtime: dist/main.mjs (esbuild, scripts/bundle.mjs) + lua/ + migrations/. No node_modules,
# no pnpm, no dev dependencies. Native externals (e.g. sharp for admin-api) are installed with NATIVE_DEPS.

ARG NODE_IMAGE=node:22-bookworm-slim

# ---------------------------------------------------------------- build
FROM ${NODE_IMAGE} AS build
ARG SERVICE_DIR
ARG ENTRY=main.mjs
ENV PNPM_HOME=/pnpm CI=true
WORKDIR /repo
# Optional egress proxy / private CA (corporate DC networks): pass --build-arg HTTPS_PROXY=... and
# --secret id=ca,src=/path/ca-bundle.crt. Both are no-ops when absent.
RUN --mount=type=secret,id=ca,required=false \
    if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    NODE_USE_ENV_PROXY=1 corepack enable && NODE_USE_ENV_PROXY=1 corepack prepare pnpm@10.28.0 --activate
COPY . .
# --filter "<dir>..." installs the workspace and everything it depends on, nothing else.
RUN --mount=type=cache,id=pnpm,target=/pnpm/store --mount=type=secret,id=ca,required=false \
    if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    export NODE_USE_ENV_PROXY=1 \
 && pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile --filter "{./${SERVICE_DIR}}..." \
 && pnpm --dir "${SERVICE_DIR}" run build \
 && mkdir -p /out/dist \
 && cp "${SERVICE_DIR}/dist/${ENTRY}" /out/dist/main.mjs \
 && for d in lua migrations presets; do [ -d "${SERVICE_DIR}/$d" ] && cp -r "${SERVICE_DIR}/$d" /out/$d || true; done

# Native modules that cannot be bundled: installed alone into /native/node_modules.
FROM ${NODE_IMAGE} AS native
ARG NATIVE_DEPS=""
WORKDIR /native
RUN mkdir -p node_modules \
 && if [ -n "${NATIVE_DEPS}" ]; then npm install --omit=dev --no-audit --no-fund --ignore-scripts=false ${NATIVE_DEPS}; fi

# tini (PID 1: signal forwarding + zombie reaping). Static binary, checksum-pinned per architecture,
# so no apt/network access is needed in the runtime stage.
FROM ${NODE_IMAGE} AS tini
ARG TARGETARCH
ARG TINI_VERSION=v0.19.0
ARG TINI_SHA256_AMD64=c5b0666b4cb676901f90dfcb37106783c5fe2077b04590973b885950611b30ee
ARG TINI_SHA256_ARM64=eae1d3aa50c48fb23b8cbdf4e369d0910dfc538566bfd09df89a774aa84a48b9
ADD --checksum=sha256:${TINI_SHA256_AMD64} --chmod=0755 \
    https://github.com/krallin/tini/releases/download/${TINI_VERSION}/tini-static-amd64 /tini-amd64
ADD --checksum=sha256:${TINI_SHA256_ARM64} --chmod=0755 \
    https://github.com/krallin/tini/releases/download/${TINI_VERSION}/tini-static-arm64 /tini-arm64
RUN cp "/tini-${TARGETARCH:-amd64}" /tini

# ---------------------------------------------------------------- runtime
FROM ${NODE_IMAGE} AS runtime
ARG PORT=8080
ARG HEALTH_PATH=/healthz
# PORT_ENV: the env var the service reads its listen port from (FRONT_PORT, CONTROLLER_PORT, ADMIN_PORT).
ARG PORT_ENV=PORT
ENV NODE_ENV=production PORT=${PORT} HEALTH_PATH=${HEALTH_PATH} ${PORT_ENV}=${PORT}
COPY --from=tini /tini /usr/bin/tini
WORKDIR /app
COPY --from=build --chown=0:0 /out/ /app/
COPY --from=native /native/node_modules /app/node_modules
# Numeric non-root user; nothing under /app is writable (works with readOnlyRootFilesystem).
USER 10001:10001
EXPOSE ${PORT}
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+process.env.HEALTH_PATH).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.mjs"]
