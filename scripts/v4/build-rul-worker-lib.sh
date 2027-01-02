#!/usr/bin/env bash
# RS #742: builds `librsale_worker.{so,dylib,dll}`, the Section 5d RLFX v1 C-ABI shared library
# loaded in-process by NSH via `nsh-rul`. Links the single-source core `rul-core/src/rsale_worker.rul`
# with the thin RLFX entrypoint `rul-core/src/rsale_worker_rlfx.rul` (0 SysExit, 0 SysRead, 0 SysWrite).
# Output stays outside the repository.
#
#   scripts/v4/build-rul-worker-lib.sh [OUT_DIR]   (default: ~/.cache/rsale/worker)
#   RUL_TARGET=x86_64|aarch64|aarch64-macos|x86_64-windows  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RSALE_V4_OUT:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rsale}}/worker}"
rul_bin="${RUL_BIN:-rul}"
stdlib="${RUL_STDLIB_DIR:-/home/arch/Project/rul/stdlib}"
target="${RUL_TARGET:-}"

case "$out" in
  "$root"|"$root"/*) echo "refusing to write build output inside the repo: $out" >&2; exit 2 ;;
esac
command -v "$rul_bin" >/dev/null || { echo "rul not found (set RUL_BIN)" >&2; exit 2; }

host_os="$(uname -s)"
host_arch="$(uname -m)"
if [ -n "$target" ]; then
  case "$target" in
    x86_64|aarch64)  lib=librsale_worker.so ;;
    aarch64-macos)   lib=librsale_worker.dylib ;;
    x86_64-windows)  lib=librsale_worker.dll ;;
    *) echo "unknown RUL_TARGET: $target" >&2; exit 2 ;;
  esac
else
  case "$host_os" in
    Darwin) lib=librsale_worker.dylib ;;
    MINGW*|MSYS*|CYGWIN*) lib=librsale_worker.dll ;;
    *) lib=librsale_worker.so ;;
  esac
fi

target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"
rl_tmp="$out/worker-rlfx.rl"
trap 'rm -f "$rl_tmp"' EXIT

"$rul_bin" link --shared \
  "$stdlib/json_tape.rul" \
  "$root/rul-core/src/rsale_worker.rul" \
  "$root/rul-core/src/rsale_worker_rlfx.rul" \
  -o "$rl_tmp" >&2
"$rul_bin" check --shared "$rl_tmp" >&2

# Enforce 0 SysExit / SysRead / SysWrite in the shared library bytecode.
if "$rul_bin" inspect "$rl_tmp" | grep -qE '\bSys(Exit|Read|Write)\b'; then
  echo "build-rul-worker-lib: forbidden SysExit/SysRead/SysWrite found in $rl_tmp" >&2
  exit 1
fi

"$rul_bin" build --shared "$rl_tmp" "${target_args[@]+"${target_args[@]}"}" -o "$out/$lib" >&2
rm -f "$rl_tmp"

# On native Linux builds, verify 0 GUI libraries and 0 missing shared library dependencies.
is_native_linux=0
if [ "$host_os" = "Linux" ]; then
  if [ -z "$target" ]; then
    is_native_linux=1
  elif [ "$target" = "x86_64" ] && [ "$host_arch" = "x86_64" ]; then
    is_native_linux=1
  elif [ "$target" = "aarch64" ] && [ "$host_arch" = "aarch64" ]; then
    is_native_linux=1
  fi
fi

if [ "$is_native_linux" -eq 1 ] && command -v ldd >/dev/null; then
  ldd_out="$(ldd "$out/$lib" 2>&1)"
  if printf '%s\n' "$ldd_out" | grep -qi 'not found'; then
    echo "build-rul-worker-lib: missing shared library dependency in $out/$lib:" >&2
    printf '%s\n' "$ldd_out" >&2
    exit 1
  fi
  if printf '%s\n' "$ldd_out" | grep -qiE 'lib(gtk|gdk|webkit|glib|gio|cairo|pango|x11|xcb|wayland|qt|sdl|gl|egl|vulkan|mesa|pulse|alsa|dbus)'; then
    echo "build-rul-worker-lib: forbidden GUI/desktop library linked in $out/$lib:" >&2
    printf '%s\n' "$ldd_out" >&2
    exit 1
  fi
fi

echo "$out/$lib"
