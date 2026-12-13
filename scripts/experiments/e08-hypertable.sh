#!/bin/sh
set -u
cd "$(dirname "$0")/../.."
positions="${E08_POSITIONS:-4000000}"
arm() {
  table="$1"
  run="$2"
  npm run -s drain -- --mode batch --table "$table" --label "$table-r$run" --positions "$positions" --step-ms 207000 --timeout-seconds 900 --results-dir docs/experiments/raw/E08/drain
  if [ "$table" = hypertable ]; then
    node scripts/experiments/e08-queries.mjs --label "$table-r$run" --compress
  else
    node scripts/experiments/e08-queries.mjs --label "$table-r$run"
  fi
}
arm plain 1; arm hypertable 1
arm hypertable 2; arm plain 2
arm plain 3; arm hypertable 3
docker compose -p vehicle-tracking exec -T postgres psql -U tracking -d tracking -v ON_ERROR_STOP=1 -c "DROP TABLE IF EXISTS vehicle_positions" -f - -c "DROP EXTENSION IF EXISTS timescaledb" < src/infra/database/migrations/001_vehicle_positions.sql
