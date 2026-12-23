#!/usr/bin/env bash
# RS #385 M4a: builds `rsale-wa-worker`, the 100% pure-Rul WhatsApp worker (0 Rust, 0 .rls) that replaces the
# still-Rust `rsale-engine`. Needs only the `rul` CLI and Rul stdlib (base64, tls, ws_frame, sqlite_stmt).
# Zero GTK4/WebKit/X11; links only libc.so.6, libsqlite3.so.0, libssl.so.3, libcrypto.so.3, libz.so.1.
# Output stays outside the repo.
#
#   scripts/v4/build-rul-wa-worker.sh [OUT_DIR]   (default: ~/.cache/rsale/wa-worker)
#   RUL_TARGET=aarch64-linux|x86_64|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RSALE_V4_OUT:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rsale}}/wa-worker}"
rul_bin="${RUL_BIN:-$(command -v rul 2>/dev/null || echo "$HOME/.cargo/bin/rul")}"
stdlib="${RUL_STDLIB_DIR:-}"
if [ -z "$stdlib" ]; then
  for cand in "$HOME/Project/rul/stdlib" "$root/../rul/stdlib" "$root/../../rul/stdlib" "/usr/local/share/rul/stdlib"; do
    if [ -d "$cand" ]; then
      stdlib="$cand"
      break
    fi
  done
fi
target="${RUL_TARGET:-}"

case "$out" in
  "$root"|"$root"/*) echo "refusing to write build output inside the repo: $out" >&2; exit 2 ;;
esac
[ -x "$rul_bin" ] || command -v "$rul_bin" >/dev/null || { echo "rul not found (set RUL_BIN)" >&2; exit 2; }
[ -n "$stdlib" ] && [ -d "$stdlib" ] || { echo "Rul stdlib dir not found (set RUL_STDLIB_DIR)" >&2; exit 2; }

# NOTE: sqlite.rul must NOT be linked together with sqlite_stmt.rul. tls.rul is the patched copy (drain_err_queue(64), #386).
stdlib_mods=(
  "$stdlib/base64.rul"
  "$root/rul-core/vendor/stdlib/tls.rul"
  "$stdlib/ws_frame.rul"
  "$root/rul-core/vendor/stdlib/sqlite_stmt.rul"
)
for mod in "${stdlib_mods[@]}"; do
  [ -f "$mod" ] || { echo "missing Rul stdlib module: $mod (set RUL_STDLIB_DIR)" >&2; exit 2; }
done

exe=rsale-wa-worker
case "$target" in x86_64-windows) exe=rsale-wa-worker.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"

wa_dir="$root/rul-core/wa"
wa_mods=(
  "$root/rul-core/common/proxy_dial.rul"
  "$wa_dir/vendor/wa_crypto.rul"
  "$wa_dir/vendor/wa_proto.rul"
  "$wa_dir/vendor/wa_noise.rul"
  "$wa_dir/vendor/wa_binary.rul"
  "$wa_dir/vendor/wa_signal.rul"
  "$wa_dir/vendor/wa_store.rul"
  "$wa_dir/vendor/wa_ws.rul"
  "$wa_dir/vendor/wa_pair.rul"
  "$wa_dir/wa_db_bridge.rul"
  "$wa_dir/wa_domain_ops.rul"
  "$wa_dir/wa_worker_main.rul"
)

for m in "${wa_mods[@]}"; do
  [ -f "$m" ] || { echo "missing WhatsApp pure-Rul module: $m" >&2; exit 2; }
  "$rul_bin" check --module "$m" >&2
done

# Link stdlib + vendored wa-rl + DB bridge/domain/main -> AOT native ELF64 binary.
"$rul_bin" link -O \
  "${stdlib_mods[@]}" \
  "${wa_mods[@]}" \
  --entry wa_worker::main \
  -o "$out/rsale-wa-worker.rl" >&2

"$rul_bin" build -O "$out/rsale-wa-worker.rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/rsale-wa-worker.rl"
chmod 0755 "$out/$exe"
echo "$out/$exe"
