#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

target="${1:-}"
minutes="${MINUTES:-2}"
stamp="$(date -u +%Y%m%dT%H%M%S)"
compose="docker compose -p vehicle-tracking"
profiled="$compose -f docker-compose.yml -f docker-compose.profile.yml"

case "$target" in
  ingest)
    roles="api worker"
    scenario="ingest-steady"
    env="-e VEHICLE_STAGES=10000 -e INTERVAL_SECONDS=${INTERVAL_SECONDS:-1} -e STAGE_MINUTES=$minutes"
    ;;
  ws)
    roles="gateway"
    scenario="ws-fanout"
    env="-e HOLD_MINUTES=$minutes"
    node scripts/load-tokens.mjs
    ;;
  *)
    echo "usage: scripts/load-profile.sh <ingest|ws>   (MINUTES=2, INTERVAL_SECONDS=1 for ingest)"
    exit 2
    ;;
esac

for role in $roles; do
  mkdir -p ".local/profiles/$role"
done

$profiled build api
$profiled up -d --no-deps --wait $roles
trap '$compose up -d --no-deps --wait $roles' EXIT

$compose --profile load run --rm --no-deps $env k6 run --quiet --tag "testid=profile-$target-$stamp" "/load/$scenario.js" || true

$profiled stop $roles
for role in $roles; do
  latest="$(ls -td ".local/profiles/$role"/flamegraph-* | head -1)"
  npx 0x --visualize-only "$latest"
  echo "$role: $latest/flamegraph.html"
done
