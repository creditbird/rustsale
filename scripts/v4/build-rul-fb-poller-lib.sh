#!/usr/bin/env bash
# RS #744 (Wave 3): builds `librsale_fb_poller.{so,dylib,dll}`, the Section 5d RLFX v1 C-ABI shared library
# loaded in-process by NSH via `nsh-rul`. Links stdlib (json_tape, tls) + fb_vault + fb_graph_http +
# fb_automations + fb_messenger_sync + fb_poller_rlfx (0 io.rul, 0 SysExit/SysRead/SysWrite, 0 fork, 0 signal).
# Output stays outside the repository.
#
#   scripts/v4/build-rul-fb-poller-lib.sh [OUT_DIR]   (default: ~/.cache/rsale/fb-poller)
#   RUL_TARGET=x86_64|aarch64|aarch64-macos|x86_64-windows  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RSALE_V4_OUT:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rsale}}/fb-poller}"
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
    x86_64|aarch64)  lib=librsale_fb_poller.so ;;
    aarch64-macos)   lib=librsale_fb_poller.dylib ;;
    x86_64-windows)  lib=librsale_fb_poller.dll ;;
    *) echo "unknown RUL_TARGET: $target" >&2; exit 2 ;;
  esac
else
  case "$host_os" in
    Darwin) lib=librsale_fb_poller.dylib ;;
    MINGW*|MSYS*|CYGWIN*) lib=librsale_fb_poller.dll ;;
    *) lib=librsale_fb_poller.so ;;
  esac
fi

stdlib_mods=(
  "$stdlib/json_tape.rul"
  "$root/rul-core/vendor/stdlib/tls.rul"
)
for mod in "${stdlib_mods[@]}"; do
  [ -f "$mod" ] || { echo "missing Rul stdlib module: $mod (set RUL_STDLIB_DIR)" >&2; exit 2; }
done

fb_mods=(
  "$root/rul-core/facebook/fb_vault.rul"
  "$root/rul-core/facebook/fb_graph_http.rul"
  "$root/rul-core/facebook/fb_automations.rul"
  "$root/rul-core/facebook/fb_messenger_sync.rul"
  "$root/rul-core/facebook/fb_poller_rlfx.rul"
)
for m in "${fb_mods[@]}"; do
  [ -f "$m" ] || { echo "missing facebook pure-Rul module: $m" >&2; exit 2; }
  "$rul_bin" check --module "$m" >&2
done

target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"
rl_tmp="$out/fb-poller-rlfx.rl"
trap 'rm -f "$rl_tmp"' EXIT

"$rul_bin" link --shared \
  "${stdlib_mods[@]}" \
  "${fb_mods[@]}" \
  -o "$rl_tmp" >&2
"$rul_bin" check --shared "$rl_tmp" >&2

# Enforce 0 SysExit / SysRead / SysWrite, 0 fork(), and 0 signal/signalfd/sigprocmask in shared bytecode.
inspect_out="$("$rul_bin" inspect "$rl_tmp")"
if printf '%s\n' "$inspect_out" | grep -qE '\bSys(Exit|Read|Write)\b'; then
  echo "build-rul-fb-poller-lib: forbidden SysExit/SysRead/SysWrite found in $rl_tmp" >&2
  exit 1
fi
if printf '%s\n' "$inspect_out" | grep -qE '\bfork\b'; then
  echo "build-rul-fb-poller-lib: forbidden fork symbol found in $rl_tmp" >&2
  exit 1
fi
if printf '%s\n' "$inspect_out" | grep -qE '\b(signal|signalfd|sigprocmask)\b'; then
  echo "build-rul-fb-poller-lib: forbidden signal/signalfd/sigprocmask symbol found in $rl_tmp" >&2
  exit 1
fi

"$rul_bin" build --shared "$rl_tmp" "${target_args[@]+"${target_args[@]}"}" -o "$out/$lib" >&2
rm -f "$rl_tmp"

# On native Linux builds, verify 0 fork/signal symbols, 0 missing deps, and 0 GUI/GLib/DBus libs.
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
    if nm -D "$out/$lib" | grep -qE '\b(fork|signal|signalfd|sigprocmask)\b'; then
      echo "build-rul-fb-poller-lib: forbidden fork/signal symbol in dynamic table of $out/$lib" >&2
      exit 1
    fi
  fi
  if command -v readelf >/dev/null; then
    if readelf -Ws "$out/$lib" | grep -qE '\b(fork|signal|signalfd|sigprocmask)(@|\s|$)'; then
      echo "build-rul-fb-poller-lib: forbidden fork/signal symbol in ELF symbol table of $out/$lib" >&2
      exit 1
    fi
  fi
  if command -v ldd >/dev/null; then
    ldd_out="$(ldd "$out/$lib" 2>&1)"
    if printf '%s\n' "$ldd_out" | grep -qi 'not found'; then
      echo "build-rul-fb-poller-lib: missing shared library dependency in $out/$lib:" >&2
      printf '%s\n' "$ldd_out" >&2
      exit 1
    fi
    if printf '%s\n' "$ldd_out" | grep -qiE 'lib(gtk|gdk|webkit|glib|gobject|gio|cairo|pango|x11|xcb|wayland|qt|sdl|gl|egl|vulkan|mesa|pulse|alsa|dbus)'; then
      echo "build-rul-fb-poller-lib: forbidden GUI/desktop/GLib library linked in $out/$lib:" >&2
      printf '%s\n' "$ldd_out" >&2
      exit 1
    fi
  fi
fi

echo "$out/$lib"
