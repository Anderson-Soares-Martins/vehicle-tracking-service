#!/bin/sh
set -eu
chrome="${CHROME:-$HOME/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing}"
url="$1"
out="$2"
height="${3:-2450}"
profile="$(mktemp -d)"
trap 'rm -rf "$profile"' EXIT
"$chrome" --headless=new --disable-gpu --hide-scrollbars --user-data-dir="$profile" --window-size=1600,"$height" --virtual-time-budget="${BUDGET:-90000}" --screenshot="$out" "$url" 2>/dev/null
