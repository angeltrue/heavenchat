#!/usr/bin/env bash
# Start heaven locally. The app is built as a static site; this script runs the
# Vite dev server on http://127.0.0.1:5173 unless extra args are passed.
# Pass --host 0.0.0.0 to expose it on your network, e.g. ./start.sh --host 0.0.0.0
set -euo pipefail

cd "$(dirname "$0")"

if [ ! -d node_modules ]; then
  echo "heaven: installing dependencies…"
  npm install --no-audit --no-fund
fi

npm run dev -- "$@"
