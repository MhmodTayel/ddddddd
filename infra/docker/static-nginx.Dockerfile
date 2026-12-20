# syntax=docker/dockerfile:1.7
# Static SPA (queue page, admin) behind an unprivileged nginx. Build from the repository root:
#   docker build -f infra/docker/static-nginx.Dockerfile --build-arg APP_DIR=apps/queue-page \
#     --build-arg NGINX_CONF=queue-page --build-arg VITE_FRONT_API_URL=https://queue.tazkarti.com \
#     --build-arg CSP_API_ORIGIN=https://queue.tazkarti.com --build-arg CSP_ASSETS_ORIGIN=https://assets.queue.tazkarti.com \
#     -t flowgate/queue-page .
# One image serves every environment (#67): at container start /docker-entrypoint.d/40-flowgate-runtime.sh renders
# /tmp/flowgate/config.json (served at /config.json: FRONT_API_URL, ASSETS_BASE_URL) and the CSP headers (ADMIN_ORIGIN,
# CSP_* overrides) from env into /tmp, the only writable path, so the root filesystem stays read-only. The CSP_* build
# args and VITE_* values are only defaults (VITE_* is the queue page's fallback when /config.json is absent).
ARG NODE_IMAGE=node:22-bookworm-slim
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:1.28-alpine

FROM ${NODE_IMAGE} AS build
ARG APP_DIR
ARG NGINX_CONF
ARG VITE_FRONT_API_URL=
ARG VITE_ASSETS_URL=
ARG VITE_ADMIN_ORIGIN=
ARG VITE_TAZKARTI_URL=
ARG VITE_ADMIN_API=
ARG VITE_QUEUE_PAGE_ORIGIN=
ARG CSP_API_ORIGIN
ARG CSP_ASSETS_ORIGIN
ARG CSP_QUEUE_ORIGIN=""
ARG CSP_FRAME_ANCESTORS="'self'"
ENV CI=true PNPM_HOME=/pnpm
WORKDIR /repo
# Optional egress proxy / private CA (corporate DC networks): pass --build-arg HTTPS_PROXY=... and
# --secret id=ca,src=/path/ca-bundle.crt. Both are no-ops when absent.
RUN --mount=type=secret,id=ca,required=false \
    if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    NODE_USE_ENV_PROXY=1 corepack enable && NODE_USE_ENV_PROXY=1 corepack prepare pnpm@10.28.0 --activate
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store --mount=type=secret,id=ca,required=false \
    if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    export NODE_USE_ENV_PROXY=1 \
 && pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile --filter "{./${APP_DIR}}..." \
 && VITE_FRONT_API_URL="${VITE_FRONT_API_URL}" VITE_ASSETS_URL="${VITE_ASSETS_URL}" \
    VITE_ADMIN_ORIGIN="${VITE_ADMIN_ORIGIN}" VITE_TAZKARTI_URL="${VITE_TAZKARTI_URL}" \
    VITE_ADMIN_API="${VITE_ADMIN_API}" VITE_QUEUE_PAGE_ORIGIN="${VITE_QUEUE_PAGE_ORIGIN}" \
    pnpm --dir "${APP_DIR}" run build

FROM ${NGINX_IMAGE} AS runtime
USER root
RUN rm -f /etc/nginx/conf.d/default.conf /etc/nginx/nginx.conf
COPY infra/docker/nginx/nginx.conf /etc/nginx/nginx.conf
ARG APP_DIR
ARG NGINX_CONF
ARG CSP_API_ORIGIN
ARG CSP_ASSETS_ORIGIN
ARG CSP_QUEUE_ORIGIN=""
ARG CSP_FRAME_ANCESTORS="'self'"
COPY infra/docker/nginx/${NGINX_CONF}.conf /etc/nginx/conf.d/site.conf
COPY infra/docker/nginx/${NGINX_CONF}.headers.inc /etc/nginx/security-headers.inc.tpl
COPY --chmod=0755 infra/docker/nginx/40-flowgate-runtime.sh /docker-entrypoint.d/40-flowgate-runtime.sh
# Defaults baked from the build args; override at run time (env) to reuse one image everywhere.
ENV CSP_API_ORIGIN=${CSP_API_ORIGIN} CSP_ASSETS_ORIGIN=${CSP_ASSETS_ORIGIN} \
    CSP_QUEUE_ORIGIN=${CSP_QUEUE_ORIGIN} CSP_FRAME_ANCESTORS=${CSP_FRAME_ANCESTORS}
COPY --from=build /repo/${APP_DIR}/dist /usr/share/nginx/html
# 101 = the unprivileged image's nginx user. Writable paths: /tmp only (mount an emptyDir there).
USER 101
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD ["wget", "-qO-", "http://127.0.0.1:8080/healthz"]
CMD ["nginx", "-g", "daemon off;"]
