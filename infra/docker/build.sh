#!/usr/bin/env bash
# Builds every FlowGate image locally. Usage: infra/docker/build.sh [tag] [registry-prefix]
#   TAG=dev REGISTRY=registry.tazkarti.local/flowgate infra/docker/build.sh
# Optional behind a proxy / private CA: DOCKER_BUILD_EXTRA="--network host --build-arg HTTPS_PROXY=... --secret id=ca,src=ca.crt"
# Images whose workspace does not exist yet (admin-api, admin) are skipped with a note.
set -euo pipefail
cd "$(dirname "$0")/../.."
TAG="${TAG:-${1:-dev}}"
PREFIX="${REGISTRY:-${2:-flowgate}}"
EXTRA="${DOCKER_BUILD_EXTRA:-}"
# Public origins compiled into / allowed by the static images (override for real environments).
API_ORIGIN="${API_ORIGIN:-https://queue.tazkarti.com}"
ASSETS_ORIGIN="${ASSETS_ORIGIN:-https://assets.queue.tazkarti.com}"
ADMIN_ORIGIN="${ADMIN_ORIGIN:-https://flowgate-admin.tazkarti.internal}"
ADMIN_API_ORIGIN="${ADMIN_API_ORIGIN:-https://flowgate-admin-api.tazkarti.internal}"

node_svc() { # name dir port port_env health_path [extra build args...]
  local name=$1 dir=$2 port=$3 port_env=$4 health=$5; shift 5
  # shellcheck disable=SC2086
  docker build $EXTRA -f infra/docker/node-service.Dockerfile --build-arg SERVICE_DIR="$dir" \
    --build-arg PORT="$port" --build-arg PORT_ENV="$port_env" --build-arg HEALTH_PATH="$health" "$@" \
    -t "$PREFIX/$name:$TAG" .
}

node_svc front-api services/front-api 8080 FRONT_PORT /readyz
node_svc flow-controller services/flow-controller 9100 CONTROLLER_PORT /healthz
node_svc event-bridge services/event-bridge 9102 EVENT_BRIDGE_PORT /healthz
node_svc db-migrate packages/db 8080 PORT /healthz --build-arg ENTRY=migrate.mjs

# shellcheck disable=SC2086
docker build $EXTRA -f infra/docker/static-nginx.Dockerfile --build-arg APP_DIR=apps/queue-page \
  --build-arg NGINX_CONF=queue-page --build-arg VITE_FRONT_API_URL="$API_ORIGIN" \
  --build-arg VITE_ASSETS_URL="$ASSETS_ORIGIN" --build-arg VITE_ADMIN_ORIGIN="$ADMIN_ORIGIN" \
  --build-arg CSP_API_ORIGIN="$API_ORIGIN" --build-arg CSP_ASSETS_ORIGIN="$ASSETS_ORIGIN" \
  --build-arg CSP_FRAME_ANCESTORS="'self' $ADMIN_ORIGIN" -t "$PREFIX/queue-page:$TAG" .

if [ -d services/admin-api ]; then
  # sharp is a native module (image processing for uploads): external in the bundle, installed here.
  node_svc admin-api services/admin-api 8090 ADMIN_PORT /healthz --build-arg NATIVE_DEPS="sharp@$(node -p "require('./packages/layout-service/package.json').dependencies.sharp.replace(/^[^0-9]*/,'')")"
else echo "skip admin-api: services/admin-api not present"; fi

if [ -d apps/admin ]; then
  # shellcheck disable=SC2086
  docker build $EXTRA -f infra/docker/static-nginx.Dockerfile --build-arg APP_DIR=apps/admin \
    --build-arg NGINX_CONF=admin --build-arg VITE_ADMIN_API="$ADMIN_API_ORIGIN" \
    --build-arg VITE_QUEUE_PAGE_ORIGIN="$API_ORIGIN" \
    --build-arg VITE_ASSETS_URL="$ASSETS_ORIGIN" --build-arg CSP_API_ORIGIN="$ADMIN_API_ORIGIN" \
    --build-arg CSP_ASSETS_ORIGIN="$ASSETS_ORIGIN" --build-arg CSP_QUEUE_ORIGIN="$API_ORIGIN" \
    -t "$PREFIX/admin:$TAG" .
else echo "skip admin: apps/admin not present"; fi
