#!/bin/sh
set -u
cd "$(dirname "$0")/../.."
run() { npm run -s stream -- --client ws --fanout "$1" --token-scope all --monitors 50 --label "$1-r$2" --results-dir docs/experiments/raw/E04; }
run fleet 1; run broadcast 1
run broadcast 2; run fleet 2
run fleet 3; run broadcast 3
