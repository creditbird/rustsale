#!/usr/bin/env bash
# Builds the RustSale v4 Rul core: librustsale_core.{so,dylib,dll}, the `cap FFI` SQLite library
# librustsale_db.{so,dylib,dll} (#133 A1, links stdlib json_tape), the test-only probe library, and
# the bundled AI rule plugin once, only to check its exports against the committed header.
#
#   rul link --shared  <stdlib modules> rul-core/src/rustsale_core.rul -o <out>/rustsale_core.rl
#   rul build --shared <out>/rustsale_core.rl --header <out>/rustsale_core.generated.h -o <out>/librustsale_core.so
#
# Output goes OUTSIDE the repo (default: ${XDG_CACHE_HOME:-$HOME/.cache}/rustsale-v4/rul-core, override
# with RUSTSALE_V4_OUT or the first argument). Nothing is written under the source tree.
#
# Env: RUL_BIN (default `rul`), RUL_STDLIB_DIR (default /home/arch/Project/rul/stdlib),
#      RUL_TARGET (x86_64|aarch64|aarch64-macos|x86_64-windows; default = this host).
# Prints the absolute path of the core library as its last line (consumed by `cargo test` via
# RUSTSALE_RUL_CORE_LIB).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
src="$root/rul-core/src"
out="${1:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rustsale-v4/rul-core}}"
rul_bin="${RUL_BIN:-rul}"
stdlib="${RUL_STDLIB_DIR:-/home/arch/Project/rul/stdlib}"
target="${RUL_TARGET:-}"

case "$out" in
  "$root"|"$root"/*) echo "refusing to write build output inside the repo: $out" >&2; exit 2 ;;
esac
command -v "$rul_bin" >/dev/null || { echo "rul not found (set RUL_BIN)" >&2; exit 2; }

# Library file extension for the target.
case "${target:-host}" in
  aarch64-macos) ext=dylib ;;
  x86_64-windows) ext=dll ;;
  host) case "$(uname -s)" in Darwin) ext=dylib ;; MINGW*|MSYS*|CYGWIN*) ext=dll ;; *) ext=so ;; esac ;;
  *) ext=so ;;
esac
prefix=lib
[ "$ext" = dll ] && prefix=
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"

# rul v1.3.1+ uses `.rul` for text source; legacy core-rul-version v1.2.0 only treats `.rls` as text.
rul_ver="$("$rul_bin" --version 2>/dev/null || true)"
src_ext=rul
src_dir="$src"
stage_dir=""
cleanup_stage() {
  if [ -n "$stage_dir" ]; then
    rm -rf "$stage_dir"
  fi
}
trap cleanup_stage EXIT
if [[ "$rul_ver" == "rul 1.2."* ]]; then
  src_ext=rls
  stage_dir="$out/.v12-stage"
  rm -rf "$stage_dir"
  mkdir -p "$stage_dir"
  for f in rustsale_core conversations rustsale_probe db ai_rules; do
    cp "$src/$f.rul" "$stage_dir/$f.rls"
  done
  src_dir="$stage_dir"
fi

# stdlib modules the core links (grows with #133/#134: sqlite, slab, ...). json_tape: conversations.rul (#133 B).
stdlib_modules=(json_tape)
stdlib_files=()
for m in "${stdlib_modules[@]+"${stdlib_modules[@]}"}"; do
  stdlib_files+=("$stdlib/$m.$src_ext")
done

core_rl="$out/rustsale_core.rl"
core_lib="$out/${prefix}rustsale_core.$ext"
probe_lib="$out/${prefix}rustsale_probe.$ext"
db_rl="$out/rustsale_db.rl"
db_lib="$out/${prefix}rustsale_db.$ext"
ai_plugin_lib="$out/${prefix}rustsale_ai_rules_check.$ext"

"$rul_bin" check --shared "$src_dir/rustsale_core.$src_ext" >&2
"$rul_bin" link --shared "${stdlib_files[@]+"${stdlib_files[@]}"}" "$src_dir/rustsale_core.$src_ext" "$src_dir/conversations.$src_ext" -o "$core_rl" >&2
"$rul_bin" build --shared "$core_rl" "${target_args[@]+"${target_args[@]}"}" \
  --header "$out/rustsale_core.generated.h" -o "$core_lib" >&2
"$rul_bin" build --shared "$src_dir/rustsale_probe.$src_ext" "${target_args[@]+"${target_args[@]}"}" \
  --header "$out/rustsale_probe.generated.h" -o "$probe_lib" >&2

# #133 A1: SQLite-owning library (`cap FFI`, libsqlite3 through the Rul FFI). Its own image, so the
# host can load one private copy per connection (see abi_bridge `DbPool`).
"$rul_bin" check --module "$stdlib/json_tape.$src_ext" >&2
"$rul_bin" link --shared "$stdlib/json_tape.$src_ext" "$src_dir/db.$src_ext" -o "$db_rl" >&2
"$rul_bin" build --shared "$db_rl" "${target_args[@]+"${target_args[@]}"}" \
  --header "$out/rustsale_db.generated.h" -o "$db_lib" >&2

# AI rule plugin (#134): the host hot-compiles it at runtime (abi_bridge::AiRulePlugin); it is built
# here only so its exports can be checked against the AI RULE PLUGIN section of the header.
"$rul_bin" build --shared "$src_dir/ai_rules.$src_ext" "${target_args[@]+"${target_args[@]}"}" \
  --header "$out/ai_rules.generated.h" -o "$ai_plugin_lib" >&2
rm -f "$ai_plugin_lib"

# The committed header must agree with what the compiler generated, in both directions, and the
# shipped core must not export a trap probe (Alice M2/M3, PR #137).
python3 -I "$root/scripts/v4/check-abi-header.py" --self-test >/dev/null
python3 -I "$root/scripts/v4/check-abi-header.py" "$root/rul-core/abi/rustsale_core.h" \
  core="$out/rustsale_core.generated.h" probe="$out/rustsale_probe.generated.h" \
  ai-plugin="$out/ai_rules.generated.h" db="$out/rustsale_db.generated.h" >&2

echo "$core_lib"
