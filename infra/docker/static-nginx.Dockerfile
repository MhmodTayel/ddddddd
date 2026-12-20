# syntax=docker/dockerfile:1.7
# Static SPA (queue page, admin) behind an unprivileged nginx. Build from the repository root:
#   docker build -f infra/docker/static-nginx.Dockerfile --build-arg APP_DIR=apps/queue-page \
#     --build-arg NGINX_CONF=queue-page --build-arg VITE_FRONT_API_URL=https://queue.tazkarti.com \
#     --build-arg CSP_API_ORIGIN=https://queue.tazkarti.com --build-arg CSP_ASSETS_ORIGIN=https://assets.queue.tazkarti.com \
#     -t flowgate/queue-page .
# VITE_* values are compiled into the bundle; CSP_* values are substituted into the nginx config at build time
# (the image has no entrypoint templating, so it runs with a read-only root filesystem).
ARG NODE_IMAGE=node:22-bookworm-slim
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:1.28-alpine

FROM ${NODE_IMAGE} AS build
ARG APP_DIR
ARG NGINX_CONF
ARG VITE_FRONT_API_URL=
ARG VITE_ASSETS_URL=
ARG VITE_ADMIN_ORIGIN=
ARG VITE_TAZKARTI_URL=
ARG VITE_ADMIN_API_URL=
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
    VITE_ADMIN_API_URL="${VITE_ADMIN_API_URL}" \
    pnpm --dir "${APP_DIR}" run build \
 && mkdir /tmp/nginx-out \
 && for f in "${NGINX_CONF}.conf" "${NGINX_CONF}.headers.inc"; do \
      sed -e "s|__CSP_API_ORIGIN__|${CSP_API_ORIGIN}|g" \
          -e "s|__CSP_ASSETS_ORIGIN__|${CSP_ASSETS_ORIGIN}|g" \
          -e "s|__CSP_QUEUE_ORIGIN__|${CSP_QUEUE_ORIGIN}|g" \
          -e "s|__CSP_FRAME_ANCESTORS__|${CSP_FRAME_ANCESTORS}|g" \
          "infra/docker/nginx/$f" > "/tmp/nginx-out/$f"; done

FROM ${NGINX_IMAGE} AS runtime
USER root
RUN rm -f /etc/nginx/conf.d/default.conf /etc/nginx/nginx.conf
COPY infra/docker/nginx/nginx.conf /etc/nginx/nginx.conf
COPY --from=build /tmp/nginx-out/*.conf /etc/nginx/conf.d/site.conf
COPY --from=build /tmp/nginx-out/*.headers.inc /etc/nginx/security-headers.inc
ARG APP_DIR
COPY --from=build /repo/${APP_DIR}/dist /usr/share/nginx/html
# 101 = the unprivileged image's nginx user. Writable paths: /tmp only (mount an emptyDir there).
USER 101
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD ["wget", "-qO-", "http://127.0.0.1:8080/healthz"]
CMD ["nginx", "-g", "daemon off;"]
