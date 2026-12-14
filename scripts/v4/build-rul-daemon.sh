#!/usr/bin/env bash
# RS-V4 #345: builds `rustsale-daemon`, the standalone pure-Rul headless daemon
# supervising `rustsale-rul-worker` + `rustsale-engine` over NDJSON pipes and serving
# GET /healthz, POST /v1/rpc, and POST /mcp (MCP 2025-06-18, 10 tools) on 127.0.0.1.
# Needs only the `rul` CLI and Rul stdlib (zero Rust, zero Cargo, zero GTK4/X11).
# Output stays outside the repo.
#
#   scripts/v4/build-rul-daemon.sh [OUT_DIR]   (default: ~/.cache/rustsale-v4/p3)
#   RUL_TARGET=aarch64-linux|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rustsale-v4}/p3}"
rul_bin="${RUL_BIN:-$(command -v rul 2>/dev/null || echo "$HOME/.cargo/bin/rul")}"
stdlib="${RUL_STDLIB_DIR:-/home/arch/Project/rul/stdlib}"
target="${RUL_TARGET:-}"

case "$out" in
  "$root"|"$root"/*) echo "refusing to write build output inside the repo: $out" >&2; exit 2 ;;
esac
[ -x "$rul_bin" ] || command -v "$rul_bin" >/dev/null || { echo "rul not found (set RUL_BIN)" >&2; exit 2; }
for mod in io.rls json_tape.rls; do
  [ -f "$stdlib/$mod" ] || { echo "missing Rul stdlib module: $stdlib/$mod (set RUL_STDLIB_DIR)" >&2; exit 2; }
done

exe=rustsale-daemon
case "$target" in x86_64-windows) exe=rustsale-daemon.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"

# Verify each pure-Rul daemon module (plus shared campaign_sched.rls) independently first.
"$rul_bin" check --module "$root/rul-core/campaigns/campaign_sched.rls" >&2
for m in \
  daemon_sha256.rls \
  daemon_media.rls \
  daemon_auth.rls \
  daemon_children.rls \
  daemon_ops.rls \
  daemon_main.rls
do
  "$rul_bin" check --module "$root/rul-core/daemon/$m" >&2
done

# Link stdlib + campaign scheduler core + daemon modules and compile to a standalone native binary.
"$rul_bin" link \
  "$stdlib/io.rls" \
  "$stdlib/json_tape.rls" \
  "$root/rul-core/campaigns/campaign_sched.rls" \
  "$root/rul-core/daemon/daemon_sha256.rls" \
  "$root/rul-core/daemon/daemon_media.rls" \
  "$root/rul-core/daemon/daemon_auth.rls" \
  "$root/rul-core/daemon/daemon_children.rls" \
  "$root/rul-core/daemon/daemon_ops.rls" \
  "$root/rul-core/daemon/daemon_main.rls" \
  --entry daemon::main \
  -o "$out/rustsale-daemon.rul" >&2

"$rul_bin" build "$out/rustsale-daemon.rul" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/rustsale-daemon.rul"
echo "$out/$exe"
