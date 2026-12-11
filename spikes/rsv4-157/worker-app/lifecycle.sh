#!/usr/bin/env bash
# RS v4 #157: the worker child must not outlive the app.
#  1. normal end: `nsh test Lifecycle.test.ts` finishes -> the worker pid is gone;
#  2. crash: the app (nsh test and its dev host) is SIGKILLed while the worker runs (../manual-tests/
#     Hold.test.ts keeps the app open) -> the worker sees EOF on stdin and exits.
# Needs rustsale-rul-worker on PATH (see test.sh).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
gone() { for _ in $(seq 50); do kill -0 "$1" 2>/dev/null || return 0; sleep 0.1; done; return 1; }

log=$(mktemp)
nsh test Lifecycle.test.ts --target tui >"$log" 2>&1
pid=$(sed -n 's/.*WORKER_PID \([0-9]*\).*/\1/p' "$log" | head -1)
[ -n "$pid" ] || { cat "$log"; exit 1; }
gone "$pid" && echo "normal exit: worker $pid gone" || { echo "FAIL: worker $pid still running"; exit 1; }

(cd ../manual-tests && exec nsh test Hold.test.ts --target tui) >"$log" 2>&1 &
app=$!
for _ in $(seq 100); do grep -q WORKER_PID "$log" && break; sleep 0.1; done
pid=$(sed -n 's/.*WORKER_PID \([0-9]*\).*/\1/p' "$log" | head -1)
[ -n "$pid" ] || { cat "$log"; kill -9 "$app"; exit 1; }
# Kill the whole app side (nsh test and the host it runs) without signalling the worker.
for p in $(pgrep -P "$app") "$app"; do [ "$p" != "$pid" ] && kill -9 "$p" 2>/dev/null || true; done
wait "$app" 2>/dev/null || true
gone "$pid" && echo "crash (SIGKILL app): worker $pid gone" || { echo "FAIL: worker $pid orphaned"; ps -o pid,ppid,stat,cmd -p "$pid"; exit 1; }
rm -f "$log"
