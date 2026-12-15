#!/bin/sh
set -u
cd "$(dirname "$0")/../.."
run() { node scripts/experiments/e10-stream-run.mjs --results-dir docs/experiments/raw/E10 "$@"; }
arm() {
  case "$1" in
    ws) run --client ws --label "ws-r$2" ;;
    none) run --client none --label "none-r$2" ;;
    poll1000) run --client poll --poll-interval-ms 1000 --label "poll1000-r$2" ;;
    poll500) run --client poll --poll-interval-ms 500 --label "poll500-r$2" ;;
  esac
}
arm ws 1; arm poll1000 1; arm poll500 1; arm none 1
arm poll1000 2; arm poll500 2; arm none 2; arm ws 2
arm poll500 3; arm none 3; arm ws 3; arm poll1000 3
