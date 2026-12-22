#!/usr/bin/env bash
# RS #549: builds `rsale-kelvot-sync`, the standalone pure-Rul RSale v4 -> KELVOT ERP CRM sync CLI.
# Needs only the `rul` CLI and Rul stdlib (json_tape.rul, sqlite_stmt.rul, vendored tls.rul) — zero Rust, zero Cargo,
# zero GTK4/WebKit/X11. Links only libc.so.6, libsqlite3.so.0, libssl.so.3, libcrypto.so.3.
# Output stays outside the repository.
#
#   scripts/v4/build-rul-kelvot-sync.sh [OUT_DIR]   (default: ~/.cache/rsale/kelvot-sync)  -> prints $OUT_DIR/rsale-kelvot-sync
#   RUL_TARGET=aarch64-linux|x86_64|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RSALE_V4_OUT:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rsale}}/kelvot-sync}"
rul_bin="${RUL_BIN:-$(command -v rul 2>/dev/null || echo "$HOME/.cargo/bin/rul")}"
target="${RUL_TARGET:-}"
ks="$root/rul-core/kelvot-sync"

stdlib="${RUL_STDLIB_DIR:-}"
if [ -z "$stdlib" ]; then
  for cand in "$HOME/Project/rul/stdlib" "$root/../rul/stdlib" "$root/../../rul/stdlib" "/usr/local/share/rul/stdlib"; do
    if [ -d "$cand" ]; then
      stdlib="$cand"
      break
    fi
  done
fi

case "$out" in
  "$root"|"$root"/*) echo "refusing to write build output inside the repo: $out" >&2; exit 2 ;;
esac
[ -x "$rul_bin" ] || command -v "$rul_bin" >/dev/null || { echo "rul not found (set RUL_BIN)" >&2; exit 2; }
for mod in json_tape.rul sqlite_stmt.rul; do
  [ -f "$stdlib/$mod" ] || { echo "missing Rul stdlib module: $stdlib/$mod (set RUL_STDLIB_DIR)" >&2; exit 2; }
done
vendor_tls="$root/rul-core/vendor/stdlib/tls.rul"
[ -f "$vendor_tls" ] || { echo "missing vendored Rul stdlib module: $vendor_tls" >&2; exit 2; }

exe=rsale-kelvot-sync
case "$target" in x86_64-windows) exe=rsale-kelvot-sync.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"

mods=(
  "$ks/ks_http.rul"
  "$ks/ks_store.rul"
  "$ks/ks_json.rul"
  "$ks/ks_ops.rul"
  "$ks/ks_main.rul"
)

for m in "${mods[@]}"; do
  "$rul_bin" check --module "$m" >&2 || { echo "rul check failed: $m" >&2; exit 1; }
done

"$rul_bin" link -O \
  "$vendor_tls" \
  "$stdlib/json_tape.rul" \
  "$root/rul-core/vendor/stdlib/sqlite_stmt.rul" \
  "${mods[@]}" \
  --entry ks_main::main \
  -o "$out/rsale-kelvot-sync.rl" >&2

"$rul_bin" build -O "$out/rsale-kelvot-sync.rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/rsale-kelvot-sync.rl"
chmod 0755 "$out/$exe"
echo "$out/$exe"
