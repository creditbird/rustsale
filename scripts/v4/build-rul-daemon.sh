#!/usr/bin/env bash
# RS-V4 #345: builds `rsale-daemon`, the standalone pure-Rul headless daemon
# supervising `rsale-rul-worker` + `rsale-engine` over NDJSON pipes and serving
# GET /healthz, POST /v1/rpc, and POST /mcp (MCP 2025-06-18, 16 tools), GET /skill.md + /llms.txt on 127.0.0.1.
# Needs only the `rul` CLI and Rul stdlib (zero Rust, zero Cargo, zero GTK4/X11).
# Output stays outside the repo.
#
#   scripts/v4/build-rul-daemon.sh [OUT_DIR]   (default: ~/.cache/rsale/p3)
#   RUL_TARGET=aarch64-linux|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RSALE_V4_OUT:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rsale}}/p3}"
rul_bin="${RUL_BIN:-$(command -v rul 2>/dev/null || echo "$HOME/.cargo/bin/rul")}"
stdlib="${RUL_STDLIB_DIR:-/home/arch/Project/rul/stdlib}"
target="${RUL_TARGET:-}"

case "$out" in
  "$root"|"$root"/*) echo "refusing to write build output inside the repo: $out" >&2; exit 2 ;;
esac
[ -x "$rul_bin" ] || command -v "$rul_bin" >/dev/null || { echo "rul not found (set RUL_BIN)" >&2; exit 2; }
for mod in io.rul json_tape.rul; do
  [ -f "$stdlib/$mod" ] || { echo "missing Rul stdlib module: $stdlib/$mod (set RUL_STDLIB_DIR)" >&2; exit 2; }
done

exe=rsale-daemon
case "$target" in x86_64-windows) exe=rsale-daemon.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"

# Verify each pure-Rul daemon module (plus shared campaign_sched.rul, proxy_dial.rul, secret_vault.rul) independently first.
"$rul_bin" check --module "$root/rul-core/common/proxy_dial.rul" >&2
"$rul_bin" check --module "$root/rul-core/common/secret_vault.rul" >&2
"$rul_bin" check --module "$root/rul-core/campaigns/campaign_sched.rul" >&2
for m in \
  daemon_sha256.rul \
  daemon_media.rul \
  daemon_agent.rul \
  daemon_auth.rul \
  daemon_children.rul \
  daemon_pool.rul \
  daemon_storage.rul \
  daemon_desktop.rul \
  daemon_ops.rul \
  daemon_skill.rul \
  daemon_intake.rul \
  daemon_main.rul
do
  "$rul_bin" check --module "$root/rul-core/daemon/$m" >&2
done

# Link stdlib + shared common/campaign modules + daemon modules and compile to a standalone native binary.
"$rul_bin" link \
  "$stdlib/io.rul" \
  "$stdlib/json_tape.rul" \
  "$root/rul-core/campaigns/campaign_sched.rul" \
  "$root/rul-core/daemon/daemon_sha256.rul" \
  "$root/rul-core/daemon/daemon_media.rul" \
  "$root/rul-core/daemon/daemon_agent.rul" \
  "$root/rul-core/daemon/daemon_auth.rul" \
  "$root/rul-core/daemon/daemon_children.rul" \
  "$root/rul-core/common/proxy_dial.rul" \
  "$root/rul-core/common/secret_vault.rul" \
  "$root/rul-core/daemon/daemon_pool.rul" \
  "$root/rul-core/daemon/daemon_storage.rul" \
  "$root/rul-core/daemon/daemon_desktop.rul" \
  "$root/rul-core/daemon/daemon_ops.rul" \
  "$root/rul-core/daemon/daemon_skill.rul" \
  "$root/rul-core/daemon/daemon_intake.rul" \
  "$root/rul-core/daemon/daemon_main.rul" \
  --entry daemon::main \
  -o "$out/rsale-daemon.rl" >&2

"$rul_bin" build "$out/rsale-daemon.rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/rsale-daemon.rl"
echo "$out/$exe"
