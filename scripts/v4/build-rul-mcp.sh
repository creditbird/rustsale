#!/usr/bin/env bash
# RS-V4 #346: builds `rustsale-mcp`, the standalone pure-Rul 10-tool MCP server
# supporting both stdio JSON-RPC 2.0 and Streamable HTTP POST /mcp (protocol 2025-06-18).
# Needs only the `rul` CLI and Rul stdlib (zero Rust, zero Cargo). Output stays outside the repo.
#
#   scripts/v4/build-rul-mcp.sh [OUT_DIR]   (default: ~/.cache/rustsale-v4/p3)
#   RUL_TARGET=aarch64-macos|x86_64-windows|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rustsale-v4}/p3}"
rul_bin="${RUL_BIN:-$(command -v rul 2>/dev/null || echo "$HOME/.cargo/bin/rul")}"
stdlib="${RUL_STDLIB_DIR:-/home/arch/Project/rul/stdlib}"
target="${RUL_TARGET:-}"

case "$out" in
  "$root"|"$root"/*) echo "refusing to write build output inside the repo: $out" >&2; exit 2 ;;
esac
[ -x "$rul_bin" ] || command -v "$rul_bin" >/dev/null || { echo "rul not found (set RUL_BIN)" >&2; exit 2; }
for mod in io.rls json_tape.rls http_client.rls; do
  [ -f "$stdlib/$mod" ] || { echo "missing Rul stdlib module: $stdlib/$mod (set RUL_STDLIB_DIR)" >&2; exit 2; }
done

exe=rustsale-mcp
case "$target" in x86_64-windows) exe=rustsale-mcp.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"

# Verify each pure-Rul MCP module independently first.
for m in mcp_http_client.rls mcp_handler.rls mcp_main.rls; do
  "$rul_bin" check --module "$root/rul-core/mcp/$m" >&2
done

# Link stdlib + MCP modules and compile to a standalone native binary.
"$rul_bin" link \
  "$stdlib/io.rls" \
  "$stdlib/json_tape.rls" \
  "$stdlib/http_client.rls" \
  "$root/rul-core/mcp/mcp_http_client.rls" \
  "$root/rul-core/mcp/mcp_handler.rls" \
  "$root/rul-core/mcp/mcp_main.rls" \
  --entry mcp::main \
  -o "$out/rustsale-mcp.rl" >&2

"$rul_bin" build "$out/rustsale-mcp.rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/rustsale-mcp.rl"
echo "$out/$exe"
