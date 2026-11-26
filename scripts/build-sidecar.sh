#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

TARGET="$(rustc -vV | sed -n 's/^host: //p')"
if [ -z "$TARGET" ]; then
  case "$(uname -m)" in
    arm64) TARGET="aarch64-apple-darwin" ;;
    x86_64) TARGET="x86_64-apple-darwin" ;;
    *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
  esac
fi

mkdir -p apps/desktop/src-tauri/binaries
OUT="apps/desktop/src-tauri/binaries/chorux-server-$TARGET"
echo "→ compiling Chorux server sidecar for $TARGET"
bun build --compile --root . --define CHORUX_COMPILED_SIDECAR=true \
  apps/server/src/index.ts packages/tools/src/file-search-worker.ts --outfile "$OUT"
ls -lh "$OUT"
