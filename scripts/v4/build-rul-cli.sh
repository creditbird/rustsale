#!/usr/bin/env bash
# RS-V4 #347: builds `rustsale-cli` (pure Rul, 0 Rust). Needs only the `rul` CLI: every module is a committed `.rls`
# under rul-core/cli/ (the RSL sources `*.rsl` are compiled to `.rls` by scripts/v4/rulgen/regen-cli.sh, bun only).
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
"$rul_bin" link \
  "$cli/cli_http.rls" "$cli/sha256_hex.rls" "$cli/qr_ascii.rls" "$cli/cli_token.rls" \
  "$cli/cli_commands.rls" "$cli/cli_help.rls" "$cli/cli_main.rls" \
  -o "$out/cli.rl" >&2
"$rul_bin" build "$out/cli.rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/cli.rl"
echo "$out/$exe"
