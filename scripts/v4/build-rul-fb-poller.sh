#!/usr/bin/env bash
# RS-V4 #356: builds `rustsale-fb-poller`, the standalone pure-Rul Facebook Comment Automation poller.
# Needs only the `rul` CLI and Rul stdlib (io.rls, json_tape.rls, tls.rls) — zero Rust, zero Cargo,
# zero GTK4/WebKit/X11. Links only libc.so.6, libsqlite3.so.0, libssl.so.3, libcrypto.so.3.
# Output stays outside the repo.
#
#   scripts/v4/build-rul-fb-poller.sh [OUT_DIR]   (default: ~/.cache/rustsale-v4/fb-poller)
#   RUL_TARGET=aarch64-linux|x86_64|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rustsale-v4}/fb-poller}"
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

exe=rustsale-fb-poller
case "$target" in x86_64-windows) exe=rustsale-fb-poller.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"

# Verify each pure-Rul module independently before linking.
for m in \
  fb_vault.rls \
  fb_graph_http.rls \
  fb_automations.rls \
  fb_poller_main.rls
do
  "$rul_bin" check --module "$root/rul-core/facebook/$m" >&2
done

# Link stdlib + Facebook poller modules and compile to a standalone native binary.
"$rul_bin" link \
  "$stdlib/io.rls" \
  "$stdlib/json_tape.rls" \
  "$stdlib/tls.rls" \
  "$root/rul-core/facebook/fb_vault.rls" \
  "$root/rul-core/facebook/fb_graph_http.rls" \
  "$root/rul-core/facebook/fb_automations.rls" \
  "$root/rul-core/facebook/fb_poller_main.rls" \
  --entry fb_poller::main \
  -o "$out/rustsale-fb-poller.rul" >&2

"$rul_bin" build "$out/rustsale-fb-poller.rul" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/rustsale-fb-poller.rul"
chmod 0755 "$out/$exe"
echo "$out/$exe"
