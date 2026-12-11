#!/usr/bin/env bash
# RS-V4 #166: check and test the worker pool client (app/worker).
#   ./test.sh          -> nsh check, unit tests headless (fake child), then the real-worker test on the TUI host
#   ./test.sh --unit   -> nsh check and the unit tests only (no Rul toolchain needed)
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../../.." && pwd)
cd "$here"
nsh check
nsh test Pool.test.ts
if [ "${1:-}" = "--unit" ]; then exit 0; fi
exe=$("$repo/scripts/v4/build-rul-worker.sh" | tail -1)
export PATH="$(dirname "$exe"):$PATH"
nsh test --target tui Real.test.ts
