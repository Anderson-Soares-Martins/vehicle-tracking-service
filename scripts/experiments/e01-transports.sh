#!/bin/sh
set -u
cd "$(dirname "$0")/../.."
run() { npm run -s stream -- --client "$1" --label "$1-r$2" --results-dir docs/experiments/raw/E01; }
run ws 1; run sse 1; run poll 1; run none 1
run sse 2; run poll 2; run none 2; run ws 2
run poll 3; run none 3; run ws 3; run sse 3
