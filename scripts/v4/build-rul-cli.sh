#!/usr/bin/env bash
# RS-V4 #347 / RS #457: builds `rsale-cli` (alias `rsale`; compat symlink `rustsale-cli`) (pure Rul, 0 Rust). Needs only the `rul` CLI: every module is a committed `.rul`
# under rul-core/cli/ (hand-maintained, no generator). Each module is verified with `rul check --module` before linking.
# `backup`/`restore` (RS-V4 #422) additionally link the stdlib `sqlite_stmt` and the shared rul-core/util/backup_restore.rul.
# Output stays outside the repository.
#
#   scripts/v4/build-rul-cli.sh [OUT_DIR]   (default: ~/.cache/rsale/cli)  ->  prints $OUT_DIR/rsale-cli
#   RUL_TARGET=aarch64-macos|x86_64-windows|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RSALE_V4_OUT:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rsale}}/cli}"
rul_bin="${RUL_BIN:-rul}"
target="${RUL_TARGET:-}"
cli="$root/rul-core/cli"
util="$root/rul-core/util"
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
command -v "$rul_bin" >/dev/null || { echo "rul not found (set RUL_BIN)" >&2; exit 2; }
[ -n "$stdlib" ] && [ -f "$stdlib/sqlite_stmt.rul" ] || { echo "Rul stdlib dir not found (set RUL_STDLIB_DIR)" >&2; exit 2; }

exe=rsale-cli
case "$target" in x86_64-windows) exe=rsale-cli.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"
stdlib_mods=("$root/rul-core/vendor/stdlib/sqlite_stmt.rul")
mods=(
  "$util/backup_restore.rul"
  "$cli/cli_http.rul" "$cli/sha256_hex.rul" "$cli/qr_ascii.rul" "$cli/cli_token.rul"
  "$cli/cli_backup.rul" "$cli/cli_filter.rul" "$cli/cli_leads.rul" "$cli/cli_commands.rul" "$cli/cli_agent.rul" "$cli/cli_help.rul" "$cli/cli_main.rul"
)
for m in "${mods[@]}"; do
  "$rul_bin" check --module "$m" >&2 || { echo "rul check failed: $m" >&2; exit 1; }
done
"$rul_bin" link -O "${stdlib_mods[@]}" "${mods[@]}" -o "$out/cli.rl" >&2
"$rul_bin" build -O "$out/cli.rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/cli.rl"
# RS #457: `rsale` short alias + `rustsale-cli` compat name (relative symlinks; no copies on Windows)
case "$exe" in
  *.exe) cp -f "$out/$exe" "$out/rsale.exe"; cp -f "$out/$exe" "$out/rustsale-cli.exe" ;;
  *) ln -sf "$exe" "$out/rsale"; ln -sf "$exe" "$out/rustsale-cli" ;;
esac
echo "$out/$exe"
