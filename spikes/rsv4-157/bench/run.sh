#!/usr/bin/env bash
# RS v4 #157: worker vs RLFX leads.page latency, RSS and syscalls. Writes JSON lines to stdout.
# Needs: the worker (scripts/v4/build-rul-worker.sh), rul, cc, python3. Build output stays outside the repo.
#   spikes/rsv4-157/bench/run.sh [rounds=3] [samples=2000]
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
rounds="${1:-3}"
samples="${2:-2000}"
out="${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rustsale-v4}/bench-157"
worker="${RS_WORKER:-$out/../worker/rustsale-rul-worker}"
stdlib="${RUL_STDLIB_DIR:-/home/arch/Project/rul/stdlib}"
case "$out" in "$root"|"$root"/*) echo "refusing to write inside the repo: $out" >&2; exit 2 ;; esac
[ -x "$worker" ] || { echo "worker not found: $worker (set RS_WORKER)" >&2; exit 2; }
mkdir -p "$out/rlfx" "$out/wb"
rul link --shared "$stdlib/json_tape.rls" "$root/rul-core/src/db.rls" -o "$out/db.rl" >&2
rul build --shared "$out/db.rl" -o "$out/librustsale_db.so" >&2
cc -O2 -Wall -pthread "$here/rlfx_bench.c" -ldl -o "$out/rlfx_bench"
for r in $(seq "$rounds"); do
  "$out/rlfx_bench" "$out/librustsale_db.so" "$out/rlfx" "$samples" | sed "s/^{/{\"round\":$r,/"
  python3 "$here/worker_bench.py" "$worker" "$out/wb" --samples "$samples" --mode pipe | sed "s/^{/{\"round\":$r,/"
  python3 "$here/worker_bench.py" "$worker" "$out/wb" --samples "$samples" --mode pool | sed "s/^{/{\"round\":$r,/"
done
echo "# syscalls: worker, 1000 x leads.page minus 0" >&2
for n in 0 1000; do python3 "$here/syscalls_per_call.py" "$worker" "$out/wb" "$n" 2>&1 | sed "s/^/# worker n=$n /"; done
for n in 0 1000; do python3 "$here/syscount.py" "$out/rlfx_bench" "$out/librustsale_db.so" "$out/rlfx" "$n" 1 2>&1 | sed "s/^/# rlfx n=$n /"; done
