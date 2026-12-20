#!/bin/sh
# Runs from the nginx image's /docker-entrypoint.d at container start (uid 101, read-only root: only /tmp is
# writable). Renders from environment variables, into /tmp/flowgate:
#   config.json            queue page runtime config (#67), served at /config.json
#   security-headers.inc   the CSP / security headers from the baked template (placeholders → origins)
# Env (all optional; the image bakes build-time defaults from the CSP_* build args):
#   FRONT_API_URL / ASSETS_BASE_URL   queue page → config.json and CSP connect-src / img-src
#   CSP_API_ORIGIN, CSP_ASSETS_ORIGIN, CSP_QUEUE_ORIGIN, CSP_FRAME_ANCESTORS   build-time defaults (also settable)
#   ADMIN_ORIGIN                      queue page: appended to frame-ancestors (builder preview iframe)
set -eu
OUT=/tmp/flowgate
mkdir -p "$OUT"

origin() { printf '%s' "$1" | sed -n 's|^\(https\{0,1\}://[^/]*\).*|\1|p'; }
safe() {
  case "$1" in
    *[!A-Za-z0-9:/._@-]*) echo "40-flowgate-runtime: refusing unsafe value for $2: $1" >&2; exit 1 ;;
  esac
}

# Runtime FRONT_API_URL / ASSETS_BASE_URL win over the build-time CSP_* defaults baked into the image.
API="${FRONT_API_URL:-${CSP_API_ORIGIN:-}}"
if [ -n "${ASSETS_BASE_URL:-}" ]; then ASSETS="$ASSETS_BASE_URL"
elif [ -n "${FRONT_API_URL:-}" ]; then ASSETS="$FRONT_API_URL"
else ASSETS="${CSP_ASSETS_ORIGIN:-$API}"; fi
safe "$API" FRONT_API_URL
safe "$ASSETS" ASSETS_BASE_URL
safe "${ADMIN_ORIGIN:-}" ADMIN_ORIGIN

printf '{"frontApiUrl":"%s","assetsBaseUrl":"%s"}\n' "$API" "$ASSETS" > "$OUT/config.json"

API_O="$(origin "$API")"
ASSETS_O="$(origin "$ASSETS")"
QUEUE_O="${CSP_QUEUE_ORIGIN:-}"
ANCESTORS="${CSP_FRAME_ANCESTORS:-'self'}"
[ -n "${ADMIN_ORIGIN:-}" ] && ANCESTORS="$ANCESTORS $ADMIN_ORIGIN"
# An unset origin must not leave an empty/invalid CSP source: same-origin is already covered by 'self'.
[ -n "$API_O" ] || API_O="'self'"
[ -n "$ASSETS_O" ] || ASSETS_O="'self'"
[ -n "$QUEUE_O" ] || QUEUE_O="'self'"

sed -e "s|__CSP_API_ORIGIN__|$API_O|g" \
    -e "s|__CSP_ASSETS_ORIGIN__|$ASSETS_O|g" \
    -e "s|__CSP_QUEUE_ORIGIN__|$QUEUE_O|g" \
    -e "s|__CSP_FRAME_ANCESTORS__|$ANCESTORS|g" \
    /etc/nginx/security-headers.inc.tpl > "$OUT/security-headers.inc"
