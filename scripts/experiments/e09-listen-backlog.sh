#!/bin/sh
set -u
cd "$(dirname "$0")/../.."
results=docs/experiments/raw/E09
spike() {
  label="$1"
  shift
  npm run -s load -- ingest-spike --results-dir "$results" --label "$label" "$@"
}
a() { spike "backlog511-r$1"; }
b() { spike "backlog4096-r$1" --service-env api:HTTP_LISTEN_BACKLOG=4096; }
a 1; b 1
b 2; a 2
a 3; b 3
