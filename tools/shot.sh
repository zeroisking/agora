#!/usr/bin/env bash
# shot.sh — 用无头 Chrome 截取指定路由（桌面/手机），每次清缓存。
# 用法： bash tools/shot.sh <path> <out.png> [width] [height]
set -euo pipefail
PATH_PART="${1:-/}"
OUT="${2:-/tmp/shot.png}"
W="${3:-1440}"
H="${4:-980}"
PROFILE="$(mktemp -d /tmp/agora-shot.XXXXXX)"
trap 'rm -rf "$PROFILE"' EXIT

"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --headless=new --disable-gpu --no-sandbox --hide-scrollbars \
  --force-device-scale-factor=1 --window-size="${W},${H}" \
  --virtual-time-budget=9000 --user-data-dir="$PROFILE" \
  --screenshot="$OUT" "http://localhost:4399${PATH_PART}" >/dev/null 2>&1
echo "saved $OUT"
