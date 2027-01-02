#!/usr/bin/env bash
# RS-V4 #166 & RS #742: check and test the worker pool client (app/worker).
#   ./test.sh                              -> nsh check, unit tests headless, then real-worker tests (in-process nsh-rul + legacy process compat)
#   ./test.sh --unit                       -> nsh check and unit tests only (no Rul toolchain needed)
#   REAL_WORKER_LIB=/abs/librsale_worker.so ./test.sh -> uses prebuilt librsale_worker.so for the in-process real test
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../../.." && pwd)
cd "$here"
nsh check
nsh test Pool.test.ts
nsh test Large.test.ts
if [ "${1:-}" = "--unit" ]; then exit 0; fi

cp workerPath.ts "$here/.workerPath.ts.orig"
cp nsh.json "$here/.nsh.json.orig"
restore() {
  mv -f "$here/.workerPath.ts.orig" workerPath.ts
  mv -f "$here/.nsh.json.orig" nsh.json
}
trap restore EXIT

# 1. In-process nsh-rul (RLFX v1) real-library test (`librsale_worker.{so,dylib,dll}`, RS #742).
lib="${REAL_WORKER_LIB:-${RSALE_WORKER_LIB:-}}"
if [ -z "$lib" ]; then
  lib=$("$repo/scripts/v4/build-rul-worker-lib.sh" | tail -1)
fi
case "$lib" in /*) ;; *) echo "worker lib path must be absolute: $lib" >&2; exit 1 ;; esac
printf 'export const REAL_WORKER: string | undefined = undefined;\nexport const REAL_WORKER_LIB: string | undefined = "%s";\n' "$lib" > workerPath.ts
nsh test --target tui Real.test.ts

# 2. Legacy transport: "process" compatibility test (`rsale-rul-worker` stdio binary).
if [ "${REAL_WORKER_LIB_ONLY:-}" != "1" ]; then
  exe=$("$repo/scripts/v4/build-rul-worker.sh" | tail -1)
  # #241: the pool starts the worker by absolute path, never through PATH. Name the built file in the harness and in
  # `process.execute` (NSH matches the command string exactly), and put the committed files back on exit.
  case "$exe" in /*) ;; *) echo "build-rul-worker.sh printed a relative path: $exe" >&2; exit 1 ;; esac
  printf 'export const REAL_WORKER: string | undefined = "%s";\nexport const REAL_WORKER_LIB: string | undefined = undefined;\n' "$exe" > workerPath.ts
  sed "s#/opt/rsale/rsale-rul-worker#$exe#" "$here/.nsh.json.orig" > nsh.json
  nsh test --target tui Real.test.ts
fi
