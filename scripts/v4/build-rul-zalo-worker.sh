#!/usr/bin/env bash
# RS-V4 #370 (Epic #366): builds `rustsale-zalo-worker`, the standalone pure-Rul Zalo worker.
# Needs only the `rul` CLI and Rul stdlib (io.rls, json_tape.rls, tls.rls) — zero Rust, zero Cargo,
# zero GTK4/WebKit/X11. Links only libc.so.6, libsqlite3.so.0, libssl.so.3, libcrypto.so.3, libz.so.1.
# Output stays outside the repo.
#
#   scripts/v4/build-rul-zalo-worker.sh [OUT_DIR]   (default: ~/.cache/rustsale-v4/zalo-worker)
#   RUL_TARGET=aarch64-linux|x86_64|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rustsale-v4}/zalo-worker}"
rul_bin="${RUL_BIN:-$(command -v rul 2>/dev/null || echo "$HOME/.cargo/bin/rul")}"
stdlib="${RUL_STDLIB_DIR:-/home/arch/Project/rul/stdlib}"
target="${RUL_TARGET:-}"

case "$out" in
  "$root"|"$root"/*) echo "refusing to write build output inside the repo: $out" >&2; exit 2 ;;
esac
[ -x "$rul_bin" ] || command -v "$rul_bin" >/dev/null || { echo "rul not found (set RUL_BIN)" >&2; exit 2; }
for mod in io.rls json_tape.rls tls.rls; do
  [ -f "$stdlib/$mod" ] || { echo "missing Rul stdlib module: $stdlib/$mod (set RUL_STDLIB_DIR)" >&2; exit 2; }
done

exe=rustsale-zalo-worker
case "$target" in x86_64-windows) exe=rustsale-zalo-worker.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"

# Discover and verify each pure-Rul module in rul-core/zalo/ independently before linking.
zalo_dir="$root/rul-core/zalo"
[ -f "$zalo_dir/zalo_worker_main.rls" ] || { echo "missing $zalo_dir/zalo_worker_main.rls" >&2; exit 2; }

zalo_mods=()
for f in "$zalo_dir"/*.rls; do
  [ -f "$f" ] || continue
  [ "$(basename "$f")" = "zalo_worker_main.rls" ] && continue
  zalo_mods+=("$f")
done
zalo_mods+=("$zalo_dir/zalo_worker_main.rls")

for m in "${zalo_mods[@]}"; do
  "$rul_bin" check --module "$m" >&2
done

# Link stdlib + Zalo worker modules and compile to a standalone native binary.
"$rul_bin" link \
  "$stdlib/io.rls" \
  "$stdlib/json_tape.rls" \
  "$stdlib/tls.rls" \
  "${zalo_mods[@]}" \
  --entry zalo_worker::main \
  -o "$out/rustsale-zalo-worker.rul" >&2

"$rul_bin" build "$out/rustsale-zalo-worker.rul" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/rustsale-zalo-worker.rul"
chmod 0755 "$out/$exe"
echo "$out/$exe"
