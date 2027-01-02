#!/usr/bin/env bash
# RS-V4 #380 M1 (Epic #131): builds `rsale-license-worker`, the 100% pure-Rul license worker (0 Rust).
# Links Rul stdlib (base64, json_tape, tls, http_client, sha256) + generated license_baked.rul +
# common/secret_vault.rul + license/{license,license_main}.rul -> standalone native ELF64/Mach-O/PE32+ binary.
# Zero GTK4/WebKit/X11; links only libc.so.6, libssl.so.3, libcrypto.so.3.
# Output and generated temporary files stay outside the repo.
#
#   scripts/v4/build-rul-license-worker.sh [OUT_DIR]   (default: ~/.cache/rsale/license-worker)
#   RUL_TARGET=aarch64-linux|x86_64|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
#   Build-time Supabase baking (fail-closed):
#     RSALE_SUPABASE_URL / RUSTSALE_SUPABASE_URL / VITE_SUPABASE_URL
#     RSALE_SUPABASE_ANON_KEY / RUSTSALE_SUPABASE_ANON_KEY / VITE_SUPABASE_ANON_KEY
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RSALE_V4_OUT:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rsale}}/license-worker}"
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

stdlib_mods=(
  "$stdlib/base64.rul"
  "$stdlib/json_tape.rul"
  "$root/rul-core/vendor/stdlib/tls.rul"
  "$stdlib/http_client.rul"
  "$stdlib/sha256.rul"
)
for mod in "${stdlib_mods[@]}"; do
  [ -f "$mod" ] || { echo "missing Rul stdlib module: $mod (set RUL_STDLIB_DIR)" >&2; exit 2; }
done

# Fail-closed validation of compile-time Supabase settings (never prints values).
baked_url="${RSALE_SUPABASE_URL:-${RUSTSALE_SUPABASE_URL:-${VITE_SUPABASE_URL:-}}}"
baked_key="${RSALE_SUPABASE_ANON_KEY:-${RUSTSALE_SUPABASE_ANON_KEY:-${VITE_SUPABASE_ANON_KEY:-}}}"

validate_baked_supabase() {
  local u="$1" k="$2"
  if [ -z "$u" ] && [ -z "$k" ]; then
    return 0
  fi
  if [ -z "$u" ] || [ -z "$k" ]; then
    echo "error: build stopped: Supabase URL and anon key must both be set together when baking config" >&2
    return 1
  fi

  local u_len k_len
  u_len="$(printf '%s' "$u" | wc -c | tr -d '[:space:]')"
  k_len="$(printf '%s' "$k" | wc -c | tr -d '[:space:]')"
  if [ "$u_len" -gt 2000 ] || [ "$k_len" -gt 2000 ]; then
    echo "error: build stopped: baked Supabase config exceeds maximum allowed length (2000 bytes)" >&2
    return 1
  fi

  # Reject control characters (including CR/LF/TAB) or whitespace via hex inspection (secret never enters argv).
  if printf '%s' "$u" | od -An -tx1 -v | tr -s ' \n' '\n' | awk 'NF && $1 ~ /^([01][0-9a-f]|20|7f)$/ { exit 1 }'; then :; else
    echo "error: build stopped: SUPABASE_URL contains whitespace or control characters" >&2
    return 1
  fi
  if printf '%s' "$k" | od -An -tx1 -v | tr -s ' \n' '\n' | awk 'NF && $1 ~ /^([01][0-9a-f]|20|7f)$/ { exit 1 }'; then :; else
    echo "error: build stopped: SUPABASE_ANON_KEY contains whitespace or control characters" >&2
    return 1
  fi

  # Reject placeholders and obvious non-public markers.
  case "$u" in
    *your-project-ref*|*your_supabase*|*xyzcompany*)
      echo "error: build stopped: SUPABASE_URL still contains a placeholder value" >&2
      return 1
      ;;
  esac
  case "$k" in
    *your-project-ref*|*your_supabase*|*xyzcompany*)
      echo "error: build stopped: SUPABASE_ANON_KEY still contains a placeholder value" >&2
      return 1
      ;;
    *sb_secret_*)
      echo "error: build stopped: SUPABASE_ANON_KEY must not be an sb_secret_ key" >&2
      return 1
      ;;
    *\"*|*\'*|*\#*)
      echo "error: build stopped: SUPABASE_ANON_KEY contains disallowed quote or comment characters" >&2
      return 1
      ;;
  esac

  # Validate URL scheme & host: HTTPS required for all non-loopback hosts.
  local is_https=0 rest auth host port is_loop=0
  case "$u" in
    https://*) is_https=1; rest="${u#https://}" ;;
    http://*)  is_https=0; rest="${u#http://}" ;;
    *)
      echo "error: build stopped: SUPABASE_URL must start with https:// (or http:// for loopback)" >&2
      return 1
      ;;
  esac
  auth="${rest%%/*}"
  case "$auth" in
    ""|*@*)
      echo "error: build stopped: SUPABASE_URL has an invalid authority" >&2
      return 1
      ;;
  esac
  host="$auth"
  if [[ "$auth" == *:* ]]; then
    host="${auth%%:*}"
    port="${auth#*:}"
    if [[ ! "$port" =~ ^[0-9]{1,5}$ ]]; then
      echo "error: build stopped: SUPABASE_URL has an invalid port" >&2
      return 1
    fi
  fi
  if [ -z "$host" ]; then
    echo "error: build stopped: SUPABASE_URL has an empty host" >&2
    return 1
  fi
  if [ "$host" = "127.0.0.1" ] || [ "$host" = "localhost" ]; then
    is_loop=1
  fi
  if [ "$is_https" -eq 0 ] && [ "$is_loop" -eq 0 ]; then
    echo "error: build stopped: SUPABASE_URL must use https:// for non-loopback hosts" >&2
    return 1
  fi

  # Validate anon key: either sb_publishable_* or a 3-part JWT with JSON string claim role == "anon".
  if [[ "$k" == sb_publishable_* ]]; then
    if [ "$k_len" -le 15 ]; then
      echo "error: build stopped: SUPABASE_ANON_KEY publishable key is too short" >&2
      return 1
    fi
    return 0
  fi

  local part1 part2 part3 extra
  IFS='.' read -r part1 part2 part3 extra <<< "$k"
  if [ -n "$extra" ] || [ -z "$part1" ] || [ -z "$part2" ] || [ -z "$part3" ]; then
    echo "error: build stopped: SUPABASE_ANON_KEY is neither an sb_publishable_ key nor a 3-part JWT" >&2
    return 1
  fi
  if [[ ! "$part1" =~ ^[A-Za-z0-9_-]+$ ]] || [[ ! "$part2" =~ ^[A-Za-z0-9_-]+$ ]] || [[ ! "$part3" =~ ^[A-Za-z0-9_-]+$ ]]; then
    echo "error: build stopped: SUPABASE_ANON_KEY contains invalid base64url JWT segments" >&2
    return 1
  fi

  # Decode JWT payload strictly and verify claims.role === "anon" (never echo secret or payload).
  if command -v python3 >/dev/null 2>&1; then
    if ! BAKED_JWT_PAYLOAD="$part2" python3 - <<'PY'
import base64, json, os, sys
p = os.environ["BAKED_JWT_PAYLOAD"]
if len(p) % 4 == 1:
    sys.exit(1)
pad = "=" * ((4 - len(p) % 4) % 4)
try:
    raw = base64.urlsafe_b64decode(p + pad)
    obj = json.loads(raw.decode("utf-8"))
except Exception:
    sys.exit(1)
if not isinstance(obj, dict) or obj.get("role") != "anon":
    sys.exit(1)
PY
    then
      echo "error: build stopped: SUPABASE_ANON_KEY JWT does not have role == \"anon\"" >&2
      return 1
    fi
  elif command -v bun >/dev/null 2>&1; then
    if ! BAKED_JWT_PAYLOAD="$part2" bun -e '
      const p = process.env.BAKED_JWT_PAYLOAD ?? "";
      if (p.length % 4 === 1) process.exit(1);
      try {
        const raw = Buffer.from(p, "base64url").toString("utf8");
        const obj = JSON.parse(raw);
        if (!obj || typeof obj !== "object" || Array.isArray(obj) || obj.role !== "anon") process.exit(1);
      } catch { process.exit(1); }
    '; then
      echo "error: build stopped: SUPABASE_ANON_KEY JWT does not have role == \"anon\"" >&2
      return 1
    fi
  else
    local b64 pad rem decoded
    rem=$(( ${#part2} % 4 ))
    if [ "$rem" -eq 1 ]; then
      echo "error: build stopped: SUPABASE_ANON_KEY has invalid base64url payload length" >&2
      return 1
    fi
    pad=""
    [ "$rem" -eq 2 ] && pad="=="
    [ "$rem" -eq 3 ] && pad="="
    b64="$(printf '%s%s' "$part2" "$pad" | tr '_-' '/+')"
    if ! decoded="$(printf '%s' "$b64" | base64 -d 2>/dev/null)"; then
      echo "error: build stopped: SUPABASE_ANON_KEY JWT payload failed base64 decoding" >&2
      return 1
    fi
    if ! printf '%s' "$decoded" | grep -Eq '"role"[[:space:]]*:[[:space:]]*"anon"'; then
      echo "error: build stopped: SUPABASE_ANON_KEY JWT does not have role == \"anon\"" >&2
      return 1
    fi
  fi
  return 0
}

validate_baked_supabase "$baked_url" "$baked_key"

exe=rsale-license-worker
case "$target" in x86_64-windows) exe=rsale-license-worker.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"

baked_rul="$out/license_baked.rul"
linked_rl="$out/rsale-license-worker.rl"
cleanup() {
  rm -f "$baked_rul" "$linked_rl"
}
trap cleanup EXIT

# Generate temporary pure-Rul module carrying K_BAKED_URL and K_BAKED_KEY in data seg 0 (.rodata).
url_len="$(printf '%s' "$baked_url" | wc -c | tr -d '[:space:]')"
key_len="$(printf '%s' "$baked_key" | wc -c | tr -d '[:space:]')"
if [ "$url_len" -eq 0 ] && [ "$key_len" -eq 0 ]; then
  hex_data="00"
else
  hex_data="$(printf '%s%s' "$baked_url" "$baked_key" | od -An -tx1 -v | tr -d ' \n')"
fi

(
  umask 077
  cat > "$baked_rul" <<EOF
# Auto-generated temporary pure-Rul module for compile-time Supabase config baking.
# K_BAKED_URL: offset=0 len=${url_len}
# K_BAKED_KEY: offset=${url_len} len=${key_len}
cap NONE
default fg=1 pol=simd

export func baked::url_len 0
export func baked::url_byte 1
export func baked::key_len 2
export func baked::key_byte 3

data seg 0 hex "${hex_data}"

proof auto rule=func_sig target=baked::url_len lo=0 hi=0 witness=i64
proof auto rule=func_sig target=baked::url_byte lo=1 hi=i64 witness=i64
proof auto rule=func_sig target=baked::key_len lo=0 hi=0 witness=i64
proof auto rule=func_sig target=baked::key_byte lo=1 hi=i64 witness=i64

func_region_effect func=baked::url_len slots=none pre=owned post=owned
func_region_effect func=baked::url_byte slots=none pre=owned post=owned
func_region_effect func=baked::key_len slots=none pre=owned post=owned
func_region_effect func=baked::key_byte slots=none pre=owned post=owned

Func 0
End ${url_len}

Func 1
local %i = 0
\$lt_zero = CmpLt %i 0
\$lt_len = CmpLt %i ${url_len}
\$ge_len = MaskNot \$lt_len
\$oob = MaskOr \$lt_zero \$ge_len
If \$oob
  Return 0
End
\$b0 = ConstDataLoad u8x1 0 %i
\$r0 = Cast i64x1 \$b0
End \$r0

Func 2
End ${key_len}

Func 3
local %i = 0
\$lt_zero = CmpLt %i 0
\$lt_len = CmpLt %i ${key_len}
\$ge_len = MaskNot \$lt_len
\$oob = MaskOr \$lt_zero \$ge_len
If \$oob
  Return 0
End
\$off = Add ${url_len} %i
\$b1 = ConstDataLoad u8x1 0 \$off
\$r1 = Cast i64x1 \$b1
End \$r1
EOF
)

"$rul_bin" check --module "$baked_rul" >&2

lic_mods=(
  "$root/rul-core/common/secret_vault.rul"
  "$root/rul-core/license/lic_oauth.rul"
  "$root/rul-core/license/license.rul"
  "$root/rul-core/license/license_main.rul"
)

for m in "${lic_mods[@]}"; do
  [ -f "$m" ] || { echo "missing license pure-Rul module: $m" >&2; exit 2; }
  "$rul_bin" check --module "$m" >&2
done

# Link stdlib + baked config + common secret_vault + license modules -> binary IR (.rl) -> AOT native executable.
"$rul_bin" link -O \
  "${stdlib_mods[@]}" \
  "$baked_rul" \
  "${lic_mods[@]}" \
  --entry license_worker::main \
  -o "$linked_rl" >&2

"$rul_bin" build -O "$linked_rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
chmod 0755 "$out/$exe"
echo "$out/$exe"
