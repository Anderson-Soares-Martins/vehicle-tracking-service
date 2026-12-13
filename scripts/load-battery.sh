#!/bin/sh
set -u
cd "$(dirname "$0")/.."

rounds="${ROUNDS:-r1 r2 r3}"
failures=0

run() {
  if ! node scripts/load-run.mjs "$@"; then
    failures=$((failures + 1))
    echo "$(date -u +%FT%TZ) run failed: $*"
  fi
}

for round in $rounds; do
  echo "$(date -u +%FT%TZ) round $round"
  run ingest-steady --label "$round"
  run ingest-spike --label "$round"
  run ws-fanout --label "$round"
  run breakpoint --label "$round"
  run ingest-steady --label "chaos-$round" --results-dir docs/experiments/raw/chaos \
    --env VEHICLE_STAGES=10000 --env STAGE_MINUTES=5 \
    --kill-worker-after 120 --restart-worker-after 200
  run soak --label "$round"
done

echo "$(date -u +%FT%TZ) battery finished with $failures failed runs"
