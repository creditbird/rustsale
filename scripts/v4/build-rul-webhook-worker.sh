#!/usr/bin/env bash
# RS #732: builds `rsale-webhook-worker`, the 100% pure-Rul multi-channel Outbound Webhook sidecar
# (SQLite agent_webhooks + inbound watermark polling + per-conversation debounce batching +
# OpenSSL 3 TLS 1.2/1.3 + strict SSRF guard + HMAC-SHA256 + non-blocking fork/pipe2 delivery).
# Zero Rust code, zero GTK4/WebKit/X11; links only libc.so.6, libsqlite3.so.0, libssl.so.3, libcrypto.so.3.
# Output stays outside the repo.
#
#   scripts/v4/build-rul-webhook-worker.sh [OUT_DIR]   (default: ~/.cache/rsale/webhook-worker)
#   RUL_TARGET=aarch64-linux|x86_64|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RSALE_V4_OUT:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rsale}}/webhook-worker}"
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

vendor_stdlib="$root/rul-core/vendor/stdlib"
stdlib_mods=(
  "$stdlib/sha256.rul"
  "$stdlib/json_tape.rul"
  "$vendor_stdlib/tls.rul"
  "$vendor_stdlib/sqlite_stmt.rul"
)
for mod in "${stdlib_mods[@]}"; do
  [ -f "$mod" ] || { echo "missing Rul stdlib module: $mod (set RUL_STDLIB_DIR)" >&2; exit 2; }
done

wh_dir="$root/rul-core/webhooks"
wh_mods=(
  "$wh_dir/wh_http.rul"
  "$wh_dir/wh_db.rul"
  "$wh_dir/wh_ops.rul"
  "$wh_dir/wh_main.rul"
)

for m in "${wh_mods[@]}"; do
  [ -f "$m" ] || { echo "missing webhook pure-Rul module: $m" >&2; exit 2; }
  "$rul_bin" check --module "$m" >&2
done

exe=rsale-webhook-worker
case "$target" in x86_64-windows) exe=rsale-webhook-worker.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"
trap 'rm -f "$out/rsale-webhook-worker.rl"' EXIT

"$rul_bin" link -O \
  "${stdlib_mods[@]}" \
  "${wh_mods[@]}" \
  --entry wh_main::main \
  -o "$out/rsale-webhook-worker.rl" >&2

"$rul_bin" build -O "$out/rsale-webhook-worker.rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/rsale-webhook-worker.rl"
chmod 0755 "$out/$exe"
echo "$out/$exe"
