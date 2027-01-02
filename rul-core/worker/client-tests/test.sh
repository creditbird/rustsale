#!/usr/bin/env bash
# RS-V4 #166 & RS #742: check and test the worker pool client (app/worker).
#   ./test.sh                              -> nsh check, unit tests headless, then real-worker test (TUI)
#   ./test.sh --unit                       -> nsh check and unit tests only (no Rul toolchain needed)
#   REAL_WORKER_LIB=/abs/librsale_worker.so ./test.sh -> also exercises Real.test.ts via in-process nsh-rul
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../../.." && pwd)
cd "$here"
nsh check
nsh test Pool.test.ts
nsh test Large.test.ts
if [ "${1:-}" = "--unit" ]; then exit 0; fi

if [ -n "${REAL_WORKER_LIB:-}" ]; then
  case "$REAL_WORKER_LIB" in /*) ;; *) echo "REAL_WORKER_LIB must be an absolute path: $REAL_WORKER_LIB" >&2; exit 1 ;; esac
  cp workerPath.ts "$here/.workerPath.ts.orig"
  restore_lib() { mv -f "$here/.workerPath.ts.orig" workerPath.ts; }
  trap restore_lib EXIT
  printf 'export const REAL_WORKER: string | undefined = undefined;\nexport const REAL_WORKER_LIB: string | undefined = "%s";\n' "$REAL_WORKER_LIB" > workerPath.ts
  nsh test --target tui Real.test.ts
  exit 0
fi

exe=$("$repo/scripts/v4/build-rul-worker.sh" | tail -1)
# #241: the pool starts the worker by absolute path, never through PATH. Name the built file in the harness and in
# `process.execute` (NSH matches the command string exactly), and put the committed files back on exit.
case "$exe" in /*) ;; *) echo "build-rul-worker.sh printed a relative path: $exe" >&2; exit 1 ;; esac
cp workerPath.ts "$here/.workerPath.ts.orig"
cp nsh.json "$here/.nsh.json.orig"
restore() { mv -f "$here/.workerPath.ts.orig" workerPath.ts; mv -f "$here/.nsh.json.orig" nsh.json; }
trap restore EXIT
printf 'export const REAL_WORKER: string | undefined = "%s";\nexport const REAL_WORKER_LIB: string | undefined = undefined;\n' "$exe" > workerPath.ts
sed "s#/opt/rsale/rsale-rul-worker#$exe#" "$here/.nsh.json.orig" > nsh.json
nsh test --target tui Real.test.ts
