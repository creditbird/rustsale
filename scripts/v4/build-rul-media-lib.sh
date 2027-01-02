#!/usr/bin/env bash
# RS #743 (Wave 2): builds `librsale_media.{so,dylib,dll}`, the Section 5d RLFX v1 C-ABI shared library
# loaded in-process by NSH via `nsh-rul`. Links the single-source core `rul-core/media/media_worker_core.rul`
# with the thin RLFX entrypoint `rul-core/media/media_worker_rlfx.rul` (0 SysExit/SysRead/SysWrite, 0 fork).
# Output stays outside the repository.
#
#   scripts/v4/build-rul-media-lib.sh [OUT_DIR]   (default: ~/.cache/rsale/media-worker)
#   RUL_TARGET=x86_64|aarch64|aarch64-macos|x86_64-windows  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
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

host_os="$(uname -s)"
host_arch="$(uname -m)"
if [ -n "$target" ]; then
  case "$target" in
    x86_64|aarch64)  lib=librsale_media.so ;;
    aarch64-macos)   lib=librsale_media.dylib ;;
    x86_64-windows)  lib=librsale_media.dll ;;
    *) echo "unknown RUL_TARGET: $target" >&2; exit 2 ;;
  esac
else
  case "$host_os" in
    Darwin) lib=librsale_media.dylib ;;
    MINGW*|MSYS*|CYGWIN*) lib=librsale_media.dll ;;
    *) lib=librsale_media.so ;;
  esac
fi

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
  "$root/rul-core/media/media_worker_rlfx.rul"
)
for m in "${vendor_mods[@]}" "${media_mods[@]}"; do
  [ -f "$m" ] || { echo "missing pure-Rul module: $m" >&2; exit 2; }
  "$rul_bin" check --module "$m" >&2
done

target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"
rl_tmp="$out/media-rlfx.rl"
trap 'rm -f "$rl_tmp"' EXIT

"$rul_bin" link --shared \
  "${stdlib_mods[@]}" \
  "${vendor_mods[@]}" \
  "${media_mods[@]}" \
  -o "$rl_tmp" >&2
"$rul_bin" check --shared "$rl_tmp" >&2

# Enforce 0 SysExit / SysRead / SysWrite and 0 fork() in the shared library bytecode.
inspect_out="$("$rul_bin" inspect "$rl_tmp")"
if printf '%s\n' "$inspect_out" | grep -qE '\bSys(Exit|Read|Write)\b'; then
  echo "build-rul-media-lib: forbidden SysExit/SysRead/SysWrite found in $rl_tmp" >&2
  exit 1
fi
if printf '%s\n' "$inspect_out" | grep -qE '\bfork\b'; then
  echo "build-rul-media-lib: forbidden fork symbol found in $rl_tmp" >&2
  exit 1
fi

"$rul_bin" build --shared "$rl_tmp" "${target_args[@]+"${target_args[@]}"}" -o "$out/$lib" >&2
rm -f "$rl_tmp"

# On native Linux builds, verify 0 fork symbols, 0 missing deps, and 0 forbidden GUI/desktop libraries.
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

if [ "$is_native_linux" -eq 1 ]; then
  if command -v nm >/dev/null; then
    if nm -D "$out/$lib" | grep -qE '\bfork\b'; then
      echo "build-rul-media-lib: forbidden fork symbol in dynamic table of $out/$lib" >&2
      exit 1
    fi
  fi
  if command -v readelf >/dev/null; then
    if readelf -Ws "$out/$lib" | grep -qE '\bfork(@|\s|$)'; then
      echo "build-rul-media-lib: forbidden fork symbol in ELF symbol table of $out/$lib" >&2
      exit 1
    fi
  fi
  if command -v ldd >/dev/null; then
    ldd_out="$(ldd "$out/$lib" 2>&1)"
    if printf '%s\n' "$ldd_out" | grep -qi 'not found'; then
      echo "build-rul-media-lib: missing shared library dependency in $out/$lib:" >&2
      printf '%s\n' "$ldd_out" >&2
      exit 1
    fi
    # media_thumb.rul legitimately links libgdk_pixbuf/libglib/libgobject/libgio; forbid full GUI/display/audio/dbus toolkits.
    if printf '%s\n' "$ldd_out" | grep -qiE 'lib(gtk|gdk-4|gdk-3|webkit|cairo|pango|x11|xcb|wayland|qt|gl\.|glu|glx|gles|egl|vulkan|mesa|pulse|alsa|dbus)'; then
      echo "build-rul-media-lib: forbidden GUI/desktop library linked in $out/$lib:" >&2
      printf '%s\n' "$ldd_out" >&2
      exit 1
    fi
  fi
fi

echo "$out/$lib"
