#!/usr/bin/env bash
# RS-V4 #157 / RS #742: builds `rsale-rul-worker`, the standalone stdio NDJSON executable
# (protocol: docs/v4/WORKER_PROTOCOL.md) used by rsale-daemon, rsale-cli, rsale-mcp, and headless
# containers. Links the single-source core `rul-core/src/rsale_worker.rul` with the thin stdio
# entrypoint `rul-core/src/rsale_worker_stdio.rul`. Output stays outside the repository.
#
#   scripts/v4/build-rul-worker.sh [OUT_DIR]   (default: ~/.cache/rsale/worker)
#   RUL_TARGET=aarch64-macos|x86_64-windows|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RSALE_V4_OUT:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rsale}}/worker}"
rul_bin="${RUL_BIN:-rul}"
stdlib="${RUL_STDLIB_DIR:-/home/arch/Project/rul/stdlib}"
target="${RUL_TARGET:-}"

case "$out" in
  "$root"|"$root"/*) echo "refusing to write build output inside the repo: $out" >&2; exit 2 ;;
esac
command -v "$rul_bin" >/dev/null || { echo "rul not found (set RUL_BIN)" >&2; exit 2; }

exe=rsale-rul-worker
case "$target" in x86_64-windows) exe=rsale-rul-worker.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"
"$rul_bin" link \
  "$stdlib/json_tape.rul" \
  "$root/rul-core/src/rsale_worker.rul" \
  "$root/rul-core/src/rsale_worker_stdio.rul" \
  -o "$out/worker.rl" >&2
"$rul_bin" build "$out/worker.rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/worker.rl"
echo "$out/$exe"
