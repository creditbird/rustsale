#!/usr/bin/env bash
# RS-V4 #380 (M3, Epic #131): builds `rsale-scraper-worker`, the 100% pure-Rul NET-1 & Google Maps Scraper Supervisor.
# Needs only the `rul` CLI (v1.3.1+), Rul stdlib (base64, json_tape, tls, http_client, sqlite_stmt),
# and vendored `rul-core/vendor/stdlib/zip.rul` — zero new Rust, zero Cargo, zero GTK4/WebKit/X11.
# Links only libc.so.6, libsqlite3.so.0, libssl.so.3, libcrypto.so.3, libz.so.1.
# Output stays outside the repo.
#
#   scripts/v4/build-rul-scraper-worker.sh [OUT_DIR]   (default: ~/.cache/rsale/scraper-worker)
#   RUL_TARGET=aarch64-linux|x86_64|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RSALE_V4_OUT:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rsale}}/scraper-worker}"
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
  "$root/rul-core/vendor/stdlib/zip.rul"
)
for mod in "${stdlib_mods[@]}"; do
  [ -f "$mod" ] || { echo "missing Rul stdlib module: $mod (set RUL_STDLIB_DIR)" >&2; exit 2; }
done

exe=rsale-scraper-worker
case "$target" in x86_64-windows) exe=rsale-scraper-worker.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"

scraper_dir="$root/rul-core/scraper"
scraper_mods=(
  "$scraper_dir/net1.rul"
  "$scraper_dir/scraper_gc.rul"
  "$scraper_dir/scraper_email.rul"
  "$scraper_dir/scraper_supervisor.rul"
  "$scraper_dir/scraper_worker_main.rul"
)

for m in "${scraper_mods[@]}"; do
  [ -f "$m" ] || { echo "missing Scraper pure-Rul module: $m" >&2; exit 2; }
  "$rul_bin" check --module "$m" >&2
done

# Link stdlib + vendored zip.rul + NET-1 + Scraper Supervisor + Main -> verified .rl -> AOT native ELF64 binary.
"$rul_bin" link -O \
  "${stdlib_mods[@]}" \
  "${scraper_mods[@]}" \
  --entry scraper_worker::main \
  -o "$out/rsale-scraper-worker.rl" >&2

"$rul_bin" build -O "$out/rsale-scraper-worker.rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/rsale-scraper-worker.rl"
chmod 0755 "$out/$exe"
echo "$out/$exe"
