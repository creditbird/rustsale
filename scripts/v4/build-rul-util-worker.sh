#!/usr/bin/env bash
# RS-V4 #380 (M2, Epic #131): builds `rsale-util-worker`, the 100% pure-Rul utility worker
# (`util.hardwareId`, `importLeads.{inspectFile,execute,discardFile}` for `.xlsx`/`.csv`,
# `templates.testSmtpConnection`, `campaigns.sendEmailOutreach`).
# Zero Rust code, zero GTK4/WebKit/X11; links only libc, libsqlite3, libssl, libcrypto, libz.
# Output stays outside the repo.
#
#   scripts/v4/build-rul-util-worker.sh [OUT_DIR]   (default: ~/.cache/rsale/util-worker)
#   RUL_TARGET=aarch64-linux|x86_64|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RSALE_V4_OUT:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rsale}}/util-worker}"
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
  "$stdlib/base64.rul"
  "$stdlib/json_tape.rul"
  "$vendor_stdlib/tls.rul"
  "$vendor_stdlib/sqlite_stmt.rul"
  "$vendor_stdlib/csv.rul"
  "$vendor_stdlib/zip.rul"
  "$vendor_stdlib/smtp.rul"
)
for mod in "${stdlib_mods[@]}"; do
  [ -f "$mod" ] || { echo "missing Rul stdlib module: $mod (set RUL_STDLIB_DIR)" >&2; exit 2; }
done

util_dir="$root/rul-core/util"
util_mods=(
  "$util_dir/hardware_id.rul"
  "$util_dir/xlsx_import.rul"
  "$util_dir/backup_restore.rul"
  "$util_dir/smtp_outreach.rul"
  "$util_dir/system_open.rul"
  "$util_dir/util_worker_core.rul"
  "$util_dir/util_worker_main.rul"
)

for m in "${util_mods[@]}"; do
  [ -f "$m" ] || { echo "missing util pure-Rul module: $m" >&2; exit 2; }
  "$rul_bin" check --module "$m" >&2
done

exe=rsale-util-worker
case "$target" in x86_64-windows) exe=rsale-util-worker.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"
trap 'rm -f "$out/rsale-util-worker.rl"' EXIT

"$rul_bin" link -O \
  "${stdlib_mods[@]}" \
  "${util_mods[@]}" \
  --entry util_worker::main \
  -o "$out/rsale-util-worker.rl" >&2

"$rul_bin" build -O "$out/rsale-util-worker.rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/rsale-util-worker.rl"
chmod 0755 "$out/$exe"
echo "$out/$exe"
