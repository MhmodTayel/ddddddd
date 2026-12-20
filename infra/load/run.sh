#!/usr/bin/env bash
# Runs infra/load/flowgate.js with the grafana/k6 image on the host network.
#   RID=<room> [FRONT_URL=…] [ENQUEUE_RATE=…] infra/load/run.sh [extra k6 args]
# Results: k6's end-of-test summary on stdout; set K6_OUT=/scripts/out.json for the raw series.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
envs=()
for v in FRONT_URL RID TARGET DURATION ENQUEUE_RATE ENQUEUE_PEAK STATE_RATE JOURNEY_VUS PRE_ALLOCATED_VUS MAX_VUS; do
  [ -n "${!v-}" ] && envs+=(-e "$v=${!v}")
done
exec docker run --rm --network host -v "$here:/scripts:ro" "${envs[@]}" "${K6_IMAGE:-grafana/k6:latest}" run "$@" /scripts/flowgate.js
