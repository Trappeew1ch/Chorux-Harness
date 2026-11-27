#!/usr/bin/env bash
set -euo pipefail
exec bun "$(dirname "$0")/build-sidecar.ts"
