#!/bin/sh
set -u
cd "$(dirname "$0")/../.."
block="${E03_BLOCK:-all}"
api() {
  npm run -s load -- breakpoint --replicas "api=$1" \
    --env START_RATE=8000 --env END_RATE=40000 --env RAMP_MINUTES=8 \
    --results-dir docs/experiments/raw/E03 --label "api$1-r$2"
}
gateway() {
  npm run -s stream -- --client ws --gateways "$1" --results-dir docs/experiments/raw/E03/gateway --label "gw$1-r$2"
}
if [ "$block" != gateway ]; then
  api 1 1; api 2 1
  api 2 2; api 1 2
  api 1 3; api 2 3
  docker compose -p vehicle-tracking up -d --wait --no-deps --force-recreate api worker gateway
fi
if [ "$block" != api ]; then
  gateway 1 1; gateway 2 1
  gateway 2 2; gateway 1 2
  gateway 1 3; gateway 2 3
  docker compose -p vehicle-tracking up -d --wait --no-deps --force-recreate api worker gateway
fi
