#!/bin/sh
set -u
cd "$(dirname "$0")/../.."
block="${E07_BLOCK:-all}"
steady() {
  npm run -s load -- ingest-steady --compose-file "load/e07/$1.compose.yml" \
    --env VEHICLE_STAGES=10000 --env INTERVAL_SECONDS=5 --env STAGE_MINUTES=3 \
    --results-dir docs/experiments/raw/E07 --label "$1-r$2"
}
breakpoint() {
  npm run -s load -- breakpoint --compose-file "load/e07/$1.compose.yml" \
    --env START_RATE=8000 --env END_RATE=40000 --env RAMP_MINUTES=8 \
    --results-dir docs/experiments/raw/E07 --label "$1-r$2"
}
if [ "$block" != breakpoint ]; then
  steady nest-fastify 1; steady fastify 1; steady nest-express 1
  steady fastify 2; steady nest-express 2; steady nest-fastify 2
  steady nest-express 3; steady nest-fastify 3; steady fastify 3
fi
if [ "$block" != steady ]; then
  breakpoint nest-fastify 1; breakpoint fastify 1; breakpoint nest-express 1
  breakpoint fastify 2; breakpoint nest-express 2; breakpoint nest-fastify 2
  breakpoint nest-express 3; breakpoint nest-fastify 3; breakpoint fastify 3
fi
docker compose -p vehicle-tracking up -d --wait --no-deps --force-recreate api worker gateway
