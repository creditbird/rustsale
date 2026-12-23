#!/usr/bin/env bash
# RS #571 Wave 3: builds `rsale-email-worker`, the 100% pure-Rul multi-account Email worker
# (SMTP TLS/STARTTLS, IMAP4rev1 TLS/STARTTLS + IDLE, RFC 5322/2047 MIME & Threading,
# encrypted secret_vault via AES-256-GCM, idempotent smtp_servers -> email_accounts migration).
# Zero Rust code, zero GTK4/WebKit/X11; links only libc, libsqlite3, libssl, libcrypto, libz.
# Output stays outside the repo.
#
#   scripts/v4/build-rul-email-worker.sh [OUT_DIR]   (default: ~/.cache/rsale/email-worker)
#   RUL_TARGET=aarch64-linux|x86_64|...  cross-builds; RUL_BIN / RUL_STDLIB_DIR override.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RSALE_V4_OUT:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rsale}}/email-worker}"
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

vendor_stdlib="$root/rul-core/vendor/stdlib"
stdlib_mods=(
  "$stdlib/sha256.rul"
  "$stdlib/base64.rul"
  "$stdlib/json_tape.rul"
  "$vendor_stdlib/tls.rul"
  "$vendor_stdlib/sqlite_stmt.rul"
  "$vendor_stdlib/smtp.rul"
  "$root/rul-core/common/secret_vault.rul"
  "$root/rul-core/common/proxy_dial.rul"
)
for mod in "${stdlib_mods[@]}"; do
  [ -f "$mod" ] || { echo "missing Rul stdlib/common module: $mod (set RUL_STDLIB_DIR)" >&2; exit 2; }
done

email_dir="$root/rul-core/email"
email_mods=(
  "$email_dir/em_vault.rul"
  "$email_dir/em_mime.rul"
  "$email_dir/em_imap.rul"
  "$email_dir/em_oauth.rul"
  "$email_dir/em_db.rul"
  "$email_dir/em_ops.rul"
  "$email_dir/em_main.rul"
)

for m in "${email_mods[@]}"; do
  [ -f "$m" ] || { echo "missing email pure-Rul module: $m" >&2; exit 2; }
  "$rul_bin" check --module "$m" >&2
done

exe=rsale-email-worker
case "$target" in x86_64-windows) exe=rsale-email-worker.exe ;; esac
target_args=()
[ -n "$target" ] && target_args=(--target "$target")

mkdir -p "$out"
trap 'rm -f "$out/rsale-email-worker.rl"' EXIT

"$rul_bin" link -O \
  "${stdlib_mods[@]}" \
  "${email_mods[@]}" \
  --entry em_main::main \
  -o "$out/rsale-email-worker.rl" >&2

"$rul_bin" build -O "$out/rsale-email-worker.rl" "${target_args[@]+"${target_args[@]}"}" -o "$out/$exe" >&2
rm -f "$out/rsale-email-worker.rl"
chmod 0755 "$out/$exe"
echo "$out/$exe"
