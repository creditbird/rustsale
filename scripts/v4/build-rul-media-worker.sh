#!/usr/bin/env bash
# RS-V4 #380 (M4, Epic #131): builds `rsale-media-worker`, the 100% pure-Rul media_spool + outbox_ops worker.
# Needs only the `rul` CLI, Rul stdlib (base64, json_tape, tls, http_client, sqlite_stmt, sha256),
# vendored smtp.rul, and fb_vault.rul. Zero Rust, zero GTK4/WebKit/X11.
# Output stays outside the repo.
#
#   scripts/v4/build-rul-media-worker.sh [OUT_DIR]   (default: ~/.cache/rsale/media-worker)
#   RUL_TARGET=aarch64-linux|x86_64|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RSALE_V4_OUT:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rsale}}/media-worker}"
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

stdlib_mods=(
  "$stdlib/base64.rul"
  "$stdlib/json_tape.rul"
  "$root/rul-core/vendor/stdlib/tls.rul"
  "$stdlib/http_client.rul"
  "$root/rul-core/vendor/stdlib/sqlite_stmt.rul"
  "$stdlib/sha256.rul"
)
for mod in "${stdlib_mods[@]}"; do
  [ -f "$mod" ] || { echo "missing Rul stdlib module: $mod (set RUL_STDLIB_DIR)" >&2; exit 2; }
done

vendor_mods=(
  "$root/rul-core/vendor/stdlib/smtp.rul"
  "$root/rul-core/facebook/fb_vault.rul"
)
media_mods=(
  "$root/rul-core/media/media_path.rul"
  "$root/rul-core/media/media_spool.rul"
  "$root/rul-core/media/outbox_ops.rul"
  "$root/rul-core/media/clipboard_stage.rul"
  "$root/rul-core/media/outbox_attach.rul"
  "$root/rul-core/media/media_thumb.rul"
  "$root/rul-core/media/media_worker_core.rul"
  "$root/rul-core/media/media_worker_main.rul"
)

for m in "${vendor_mods[@]}" "${media_mods[@]}"; do
  [ -f "$m" ] || { echo "missing pure-Rul module: $m" >&2; exit 2; }
  "$rul_bin" check --module "$m" >&2
done

exe=rsale-media-worker
case "$target" in x86_64-windows) exe=rsale-media-worker.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"
trap 'rm -f "$out/rsale-media-worker.rl"' EXIT

"$rul_bin" link -O \
  "${stdlib_mods[@]}" \
  "${vendor_mods[@]}" \
  "${media_mods[@]}" \
  --entry media_worker::main \
  -o "$out/rsale-media-worker.rl" >&2

"$rul_bin" build -O "$out/rsale-media-worker.rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/rsale-media-worker.rl"
chmod 0755 "$out/$exe"
echo "$out/$exe"
