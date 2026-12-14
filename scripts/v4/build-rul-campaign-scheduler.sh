#!/usr/bin/env bash
# RS-V4 #355: builds `rustsale-campaign-scheduler`, the standalone pure-Rul Unified Multi-Step
# Campaign Scheduler.
# Needs only the `rul` CLI and Rul stdlib (io.rls) — zero Rust, zero Cargo, zero GTK4/WebKit/X11.
# Links only libc.so.6 and libsqlite3.so.0. Output stays outside the repo.
#
#   scripts/v4/build-rul-campaign-scheduler.sh [OUT_DIR]   (default: ~/.cache/rustsale-v4/campaign-scheduler)
#   RUL_TARGET=aarch64-linux|x86_64|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rustsale-v4}/campaign-scheduler}"
rul_bin="${RUL_BIN:-$(command -v rul 2>/dev/null || echo "$HOME/.cargo/bin/rul")}"
stdlib="${RUL_STDLIB_DIR:-/home/arch/Project/rul/stdlib}"
target="${RUL_TARGET:-}"

case "$out" in
  "$root"|"$root"/*) echo "refusing to write build output inside the repo: $out" >&2; exit 2 ;;
esac
[ -x "$rul_bin" ] || command -v "$rul_bin" >/dev/null || { echo "rul not found (set RUL_BIN)" >&2; exit 2; }
for mod in io.rls; do
  [ -f "$stdlib/$mod" ] || { echo "missing Rul stdlib module: $stdlib/$mod (set RUL_STDLIB_DIR)" >&2; exit 2; }
done

exe=rustsale-campaign-scheduler
case "$target" in x86_64-windows) exe=rustsale-campaign-scheduler.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"

# Verify each pure-Rul module independently before linking.
for m in \
  campaign_sched.rls \
  campaign_main.rls
do
  "$rul_bin" check --module "$root/rul-core/campaigns/$m" >&2
done

# Link stdlib + campaign scheduler modules and compile to a standalone native binary.
"$rul_bin" link \
  "$stdlib/io.rls" \
  "$root/rul-core/campaigns/campaign_sched.rls" \
  "$root/rul-core/campaigns/campaign_main.rls" \
  --entry csched_cli::main \
  -o "$out/rustsale-campaign-scheduler.rul" >&2

"$rul_bin" build "$out/rustsale-campaign-scheduler.rul" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/rustsale-campaign-scheduler.rul"
chmod 0755 "$out/$exe"
echo "$out/$exe"
