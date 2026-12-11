#!/usr/bin/env bash
# RS-V4 #157: build the Rul worker (no cargo) and run the worker conformance app's `nsh check` and
# `nsh test` on the TUI development host (headless NSH has no `process`), timing each step.
#   ./test.sh            -> build + check + test (the default tests: Worker, Lifecycle)
#   ./test.sh --lifecycle -> also run lifecycle.sh (normal exit + SIGKILL of the app)
# ../hold (Hold.test.ts) is used only by lifecycle.sh and is not in the default run.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../../.." && pwd)
now() { date +%s%N; }
ms() { echo $(( ($2 - $1) / 1000000 )); }

t0=$(now)
exe=$("$repo/scripts/v4/build-rul-worker.sh" | tail -1)
export PATH="$(dirname "$exe"):$PATH"
t1=$(now)
cd "$here"
nsh check
t2=$(now)
nsh test --target tui
t3=$(now)
echo "build worker $(ms "$t0" "$t1") ms, nsh check $(ms "$t1" "$t2") ms, nsh test $(ms "$t2" "$t3") ms, check+test $(ms "$t1" "$t3") ms"
if [ "${1:-}" = "--lifecycle" ]; then ./lifecycle.sh; fi
# qa probe #219 (alice), do not merge
