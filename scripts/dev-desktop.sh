#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f apps/desktop/dist/index.html ]; then
  echo "→ building desktop UI"
  bun run build:ui
fi

STARTED_SERVER=0
if ! curl -sf http://127.0.0.1:4317/api/health >/dev/null 2>&1; then
  echo "→ starting Chorux server on 127.0.0.1:4317"
  bun apps/server/src/index.ts &
  SERVER_PID=$!
  STARTED_SERVER=1
  for _ in $(seq 1 50); do
    if curl -sf http://127.0.0.1:4317/api/health >/dev/null 2>&1; then break; fi
    sleep 0.2
  done
fi

cleanup() {
  if [ "$STARTED_SERVER" = "1" ] && [ -n "${SERVER_PID:-}" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "→ launching Tauri shell (server stays on 127.0.0.1:4317)"
bun run --cwd apps/desktop tauri:dev
