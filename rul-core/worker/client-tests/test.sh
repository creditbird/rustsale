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
nsh test Large.test.ts
if [ "${1:-}" = "--unit" ]; then exit 0; fi
exe=$("$repo/scripts/v4/build-rul-worker.sh" | tail -1)
# #241: the pool starts the worker by absolute path, never through PATH. Name the built file in the harness and in
# `process.execute` (NSH matches the command string exactly), and put the committed files back on exit.
case "$exe" in /*) ;; *) echo "build-rul-worker.sh printed a relative path: $exe" >&2; exit 1 ;; esac
cp workerPath.ts "$here/.workerPath.ts.orig"
cp nsh.json "$here/.nsh.json.orig"
restore() { mv -f "$here/.workerPath.ts.orig" workerPath.ts; mv -f "$here/.nsh.json.orig" nsh.json; }
trap restore EXIT
printf 'export const REAL_WORKER: string | undefined = "%s";\n' "$exe" > workerPath.ts
sed "s#/opt/rustsale-v4/rustsale-rul-worker#$exe#" "$here/.nsh.json.orig" > nsh.json
nsh test --target tui Real.test.ts
