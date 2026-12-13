#!/bin/sh
set -u
cd "$(dirname "$0")/../.."
drain() {
  mode="$1"
  label="$2"
  positions="$3"
  shift 3
  npm run -s drain -- --mode "$mode" --label "$label" --positions "$positions" --results-dir docs/experiments/raw/E02/"$@"
}
large() { drain "$1" "$1-4m-r$2" 4000000 drain; }
small() { drain "$1" "$1-200k-r$2" 200000 drain; }
kill_check() { drain "$1" "$1-kill" "$2" kill --kill-at 0.5; }
large batch 1; large copy 1
large copy 2; large batch 2
large batch 3; large copy 3
small row 1; small batch 1
small batch 2; small row 2
small row 3; small batch 3
kill_check batch 1000000; kill_check copy 1000000; kill_check row 100000
