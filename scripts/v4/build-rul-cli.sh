#!/usr/bin/env bash
# RS-V4 #347: builds `rustsale-cli` (pure Rul, 0 Rust). Needs only the `rul` CLI: every module is a committed `.rul`
# under rul-core/cli/ (hand-maintained, no generator). Each module is verified with `rul check --module` before linking.
# Output stays outside the repository.
#
#   scripts/v4/build-rul-cli.sh [OUT_DIR]   (default: ~/.cache/rustsale-v4/cli)  ->  prints $OUT_DIR/rustsale-cli
#   RUL_TARGET=aarch64-macos|x86_64-windows|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rustsale-v4}/cli}"
rul_bin="${RUL_BIN:-rul}"
target="${RUL_TARGET:-}"
cli="$root/rul-core/cli"

case "$out" in
  "$root"|"$root"/*) echo "refusing to write build output inside the repo: $out" >&2; exit 2 ;;
esac
command -v "$rul_bin" >/dev/null || { echo "rul not found (set RUL_BIN)" >&2; exit 2; }

exe=rustsale-cli
case "$target" in x86_64-windows) exe=rustsale-cli.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"
mods=(
  "$cli/cli_http.rul" "$cli/sha256_hex.rul" "$cli/qr_ascii.rul" "$cli/cli_token.rul"
  "$cli/cli_commands.rul" "$cli/cli_help.rul" "$cli/cli_main.rul"
)
for m in "${mods[@]}"; do
  "$rul_bin" check --module "$m" >&2 || { echo "rul check failed: $m" >&2; exit 1; }
done
"$rul_bin" link "${mods[@]}" -o "$out/cli.rl" >&2
"$rul_bin" build "$out/cli.rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/cli.rl"
echo "$out/$exe"
