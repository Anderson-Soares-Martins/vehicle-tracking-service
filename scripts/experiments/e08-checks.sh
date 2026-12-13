#!/bin/sh
set -u
cd "$(dirname "$0")/../.."
positions="${E08_POSITIONS:-4000000}"
checks="${E08_CHECKS_DIR:-docs/experiments/raw/E08/pilots}"
drain() {
  npm run -s drain -- --mode batch --positions "$positions" --timeout-seconds 900 --results-dir "$checks/drain" "$@"
}
drain --label step-5s --step-ms 5000
drain --label step-207s --step-ms 207000
drain --table plain --vehicles 240 --step-ms 5000 --label density-plain
node scripts/experiments/e08-queries.mjs --label density-plain --results-dir "$checks/queries"
drain --table hypertable --hypertable-indexes key-only --vehicles 240 --step-ms 5000 --label density-hypertable
node scripts/experiments/e08-queries.mjs --label density-hypertable --results-dir "$checks/queries" --compress
docker compose -p vehicle-tracking exec -T postgres psql -U tracking -d tracking -v ON_ERROR_STOP=1 -c "DROP TABLE IF EXISTS vehicle_positions" -f - -c "DROP EXTENSION IF EXISTS timescaledb" < src/infra/database/migrations/001_vehicle_positions.sql
