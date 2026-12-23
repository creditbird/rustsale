#!/usr/bin/env bash
# RS #499 M4: builds `rsale-tg-worker`, the 100% pure-Rul Telegram worker (0 Rust, 0 .rls, MTProto 2.0 via tg-rl).
# Zero GTK4/WebKit/X11; links libc.so.6 and, via the sqlite_stmt stdlib module, libsqlite3/libz (packages must depend on zlib).
# Output stays outside the repo.
#
#   scripts/v4/build-rul-tg-worker.sh [OUT_DIR]   (default: ~/.cache/rsale/tg-worker)
#   RUL_TARGET=aarch64-linux|x86_64|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
#   Build-time Telegram API baking (fail-closed, optional for dev builds):
#     RSALE_TG_API_ID + RSALE_TG_API_HASH (silent compat fallback: RUSTSALE_TG_API_ID + RUSTSALE_TG_API_HASH)
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RSALE_V4_OUT:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rsale}}/tg-worker}"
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

# Fail-closed validation of compile-time Telegram API settings (never prints values or passes secrets in argv).
if [ -n "${RSALE_TG_API_ID:-}" ] || [ -n "${RSALE_TG_API_HASH:-}" ]; then
  baked_api_id="${RSALE_TG_API_ID:-}"
  baked_api_hash="${RSALE_TG_API_HASH:-}"
else
  baked_api_id="${RUSTSALE_TG_API_ID:-}"
  baked_api_hash="${RUSTSALE_TG_API_HASH:-}"
fi
baked_api_id_num=0
baked_hash_len=0
baked_hex_data="00"

validate_baked_tg() {
  local id="$1" hash="$2"
  if [ -z "$id" ] && [ -z "$hash" ]; then
    return 0
  fi
  if [ -z "$id" ] || [ -z "$hash" ]; then
    echo "error: build stopped: RSALE_TG_API_ID and RSALE_TG_API_HASH must both be set together when baking Telegram API config" >&2
    return 1
  fi

  local id_len hash_len
  id_len="$(printf '%s' "$id" | wc -c | tr -d '[:space:]')"
  if [ "$id_len" -lt 1 ] || [ "$id_len" -gt 10 ]; then
    echo "error: build stopped: RSALE_TG_API_ID must be a positive 32-bit integer (1..2147483647)" >&2
    return 1
  fi
  # Every byte must be an ASCII digit 0x30..0x39 (rejects whitespace, signs, control chars, non-ASCII).
  if printf '%s' "$id" | od -An -tx1 -v | tr -s ' \n' '\n' | awk 'NF && $1 !~ /^3[0-9]$/ { exit 1 }'; then :; else
    echo "error: build stopped: RSALE_TG_API_ID must contain ASCII digits only (no whitespace or control characters)" >&2
    return 1
  fi
  local id_num=$((10#$id))
  if [ "$id_num" -lt 1 ] || [ "$id_num" -gt 2147483647 ]; then
    echo "error: build stopped: RSALE_TG_API_ID must be within 1..2147483647" >&2
    return 1
  fi

  hash_len="$(printf '%s' "$hash" | wc -c | tr -d '[:space:]')"
  if [ "$hash_len" -ne 32 ]; then
    echo "error: build stopped: RSALE_TG_API_HASH must be exactly 32 hex characters" >&2
    return 1
  fi
  # Every byte must be ASCII hex [0-9A-Fa-f]: 0x30..0x39, 0x41..0x46, 0x61..0x66.
  if printf '%s' "$hash" | od -An -tx1 -v | tr -s ' \n' '\n' | awk 'NF && $1 !~ /^(3[0-9]|4[1-6]|6[1-6])$/ { exit 1 }'; then :; else
    echo "error: build stopped: RSALE_TG_API_HASH must contain only 32 hex characters [0-9a-fA-F]" >&2
    return 1
  fi

  baked_api_id_num="$id_num"
  baked_hash_len=32
  baked_hex_data="$(printf '%s' "$hash" | tr 'A-F' 'a-f' | od -An -tx1 -v | tr -d ' \n')"
  return 0
}

validate_baked_tg "$baked_api_id" "$baked_api_hash"

stdlib_mods=("$root/rul-core/vendor/stdlib/sqlite_stmt.rul")

exe=rsale-tg-worker
case "$target" in x86_64-windows) exe=rsale-tg-worker.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"

baked_rul="$out/tg_baked.rul"
linked_rl="$out/rsale-tg-worker.rl"
cleanup() {
  rm -f "$baked_rul" "$linked_rl"
}
trap cleanup EXIT

# Generate temporary pure-Rul module carrying compile-time Telegram api_id and api_hash (.rodata).
(
  umask 077
  cat > "$baked_rul" <<EOF
# Auto-generated temporary pure-Rul module for compile-time Telegram API config baking.
cap NONE
default fg=1 pol=simd

export func tg_baked::api_id 0
export func tg_baked::hash_len 1
export func tg_baked::hash_byte 2

data seg 0 hex "${baked_hex_data}"

proof auto rule=func_sig target=tg_baked::api_id lo=0 hi=0 witness=i64
proof auto rule=func_sig target=tg_baked::hash_len lo=0 hi=0 witness=i64
proof auto rule=func_sig target=tg_baked::hash_byte lo=1 hi=i64 witness=i64

func_region_effect func=tg_baked::api_id slots=none pre=owned post=owned
func_region_effect func=tg_baked::hash_len slots=none pre=owned post=owned
func_region_effect func=tg_baked::hash_byte slots=none pre=owned post=owned

Func 0
End ${baked_api_id_num}

Func 1
End ${baked_hash_len}

Func 2
local %i = 0
\$lt_zero = CmpLt %i 0
\$lt_len = CmpLt %i ${baked_hash_len}
\$ge_len = MaskNot \$lt_len
\$oob = MaskOr \$lt_zero \$ge_len
If \$oob
  Return 0
End
\$b0 = ConstDataLoad u8x1 0 %i
\$r0 = Cast i64x1 \$b0
End \$r0
EOF
)

"$rul_bin" check --module "$baked_rul" >&2

tg_dir="$root/rul-core/tg"
tg_mods=(
  "$root/rul-core/common/proxy_dial.rul"
  "$tg_dir/vendor/tg_crypto.rul"
  "$tg_dir/vendor/tg_net.rul"
  "$tg_dir/vendor/tg_auth.rul"
  "$tg_dir/vendor/tg_mtproto.rul"
  "$tg_dir/vendor/tg_tl.rul"
  "$tg_dir/vendor/tg_session.rul"
  "$tg_dir/vendor/tg_client.rul"
  "$tg_dir/vendor/tg_api.rul"
  "$tg_dir/vendor/tg_qr.rul"
  "$tg_dir/vendor/tg_login.rul"
  "$tg_dir/tgw_db.rul"
  "$tg_dir/tgw_mig.rul"
  "$tg_dir/tgw_ops.rul"
  "$tg_dir/tgw_main.rul"
)

for m in "${tg_mods[@]}"; do
  [ -f "$m" ] || { echo "missing Telegram pure-Rul module: $m" >&2; exit 2; }
  "$rul_bin" check --module "$m" >&2
done

# Link stdlib + baked config + vendored tg-rl + DB bridge/domain/main -> AOT native ELF64 binary.
"$rul_bin" link -O \
  "${stdlib_mods[@]+"${stdlib_mods[@]}"}" \
  "$baked_rul" \
  "${tg_mods[@]}" \
  --entry tgw_main::main \
  -o "$linked_rl" >&2

"$rul_bin" build -O "$linked_rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
chmod 0755 "$out/$exe"
echo "$out/$exe"
