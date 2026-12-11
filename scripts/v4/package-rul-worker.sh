#!/usr/bin/env bash
# RS-V4 #188 (P2-4): builds `rustsale-rul-worker` for every platform the app ships on and lays the
# result out the way the app looks it up. Needs only the `rul` CLI (see build-rul-worker.sh).
#
#   scripts/v4/package-rul-worker.sh [OUT_DIR]     (default: ~/.cache/rustsale-v4/worker-pkg)
#   RUL_WORKER_PLATFORMS="linux-x86_64 macos-aarch64"   subset to build (default: all four)
#
# Layout (ship the whole OUT_DIR as the app resource directory `worker/`):
#   worker/manifest.json                         schema 1: protocol, git commit, one entry per platform
#   worker/SHA256SUMS                            `sha256sum -c` format, paths relative to worker/
#   worker/<os>-<arch>/rustsale-rul-worker[.exe] <os>-<arch> in linux-x86_64, linux-aarch64,
#                                                macos-aarch64, windows-x86_64
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rustsale-v4}/worker-pkg}"
platforms="${RUL_WORKER_PLATFORMS:-linux-x86_64 linux-aarch64 macos-aarch64 windows-x86_64}"

case "$out" in
  "$root"|"$root"/*) echo "refusing to write build output inside the repo: $out" >&2; exit 2 ;;
esac

# platform dir -> `rul build --target` value (rul 1.2.0: x86_64|aarch64|aarch64-macos|x86_64-windows)
rul_target() {
  case "$1" in
    linux-x86_64)   echo x86_64 ;;
    linux-aarch64)  echo aarch64 ;;
    macos-aarch64)  echo aarch64-macos ;;
    windows-x86_64) echo x86_64-windows ;;
    *) echo "unknown platform: $1" >&2; return 2 ;;
  esac
}

rm -rf "$out"
mkdir -p "$out"
commit="$(git -C "$root" rev-parse HEAD 2>/dev/null || echo unknown)"
entries=()
for p in $platforms; do
  t="$(rul_target "$p")"
  mkdir -p "$out/$p"
  RUL_TARGET="$t" "$root/scripts/v4/build-rul-worker.sh" "$out/$p" >/dev/null
  exe=rustsale-rul-worker; [ "$p" = windows-x86_64 ] && exe=rustsale-rul-worker.exe
  f="$out/$p/$exe"
  [ -s "$f" ] || { echo "missing build output for $p" >&2; exit 1; }
  sum="$(sha256sum "$f" | cut -d' ' -f1)"
  size="$(stat -c %s "$f")"
  echo "$p  $t  $size B  sha256=$sum" >&2
  entries+=("    \"$p\": {\"file\": \"$p/$exe\", \"rul_target\": \"$t\", \"size\": $size, \"sha256\": \"$sum\"}")
done

( cd "$out" && find . -type f -path './*/*' ! -name manifest.json | sed 's|^\./||' | LC_ALL=C sort | xargs sha256sum > SHA256SUMS )
{
  echo '{'
  echo '  "schema": 1,'
  echo '  "name": "rustsale-rul-worker",'
  echo '  "protocol": "docs/v4/WORKER_PROTOCOL.md",'
  echo "  \"git_commit\": \"$commit\","
  echo '  "platforms": {'
  (IFS=$'\n'; printf '%s\n' "${entries[*]}" | sed '$!s/$/,/')
  echo '  }'
  echo '}'
} > "$out/manifest.json"
echo "$out"
