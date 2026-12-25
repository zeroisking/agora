#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Agora needs Node.js 22 or newer: https://nodejs.org"
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Agora needs Node.js 22 or newer. Found $(node -v)."
  exit 1
fi

if [ ! -d node_modules ] || [ ! -d node_modules/express ]; then
  echo ""
  echo "First run — installing the one dependency (Express)…"
  npm install --no-audit --no-fund
fi

echo ""
echo "Agora will be at http://localhost:${PORT:-4310}"
echo "Open /connect and give the prompt to your agent."
echo "Press Ctrl+C to stop."
echo ""
exec npm start
