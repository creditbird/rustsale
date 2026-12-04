#!/usr/bin/env bash
# Build RustSale CRM (Tauri, no-bundle) từ một worktree, có chốt chặn Supabase.
# Dùng: scripts/build-crm-release.sh <worktree> [env-file]
# Fail nếu: thiếu .env / VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY, URL là fallback
# giả (xyzcompany), hoặc bundle client chưa chứa host Supabase thật / còn chuỗi xyzcompany.
# KHÔNG in giá trị secret ra log.
set -euo pipefail

WT="${1:?usage: build-crm-release.sh <worktree> [env-file]}"
ENV_SRC="${2:-/home/arch/Project/test/RustSale_v2/.env}"
cd "$WT"

[ -f "$ENV_SRC" ] || { echo "FAIL: thiếu $ENV_SRC" >&2; exit 1; }
if [ ! -f .env ] || ! cmp -s "$ENV_SRC" .env; then cp "$ENV_SRC" .env; fi
chmod 600 .env

getv() { grep -E "^$1=" .env | head -1 | cut -d= -f2- | tr -d "\"' \r"; }
SB_URL="$(getv VITE_SUPABASE_URL)"
SB_KEY="$(getv VITE_SUPABASE_ANON_KEY)"
[ -n "$SB_URL" ] || { echo "FAIL: VITE_SUPABASE_URL trống" >&2; exit 1; }
[ -n "$SB_KEY" ] || { echo "FAIL: VITE_SUPABASE_ANON_KEY trống" >&2; exit 1; }
case "$SB_URL" in
  *xyzcompany*) echo "FAIL: VITE_SUPABASE_URL là fallback giả" >&2; exit 1 ;;
  https://*.supabase.co) ;;
  *) echo "FAIL: VITE_SUPABASE_URL không phải https://<ref>.supabase.co" >&2; exit 1 ;;
esac
SB_HOST="${SB_URL#https://}"; SB_HOST="${SB_HOST%%/*}"

mkdir -p src-tauri/binaries
cp -n /home/arch/Project/test/RustSale_v2/src-tauri/binaries/cloak-runtime-* src-tauri/binaries/ 2>/dev/null || true

bun install --frozen-lockfile
export NODE_OPTIONS=--max-old-space-size=3072
bun run i18n:compile && bun run build

# Chốt chặn bundle client (SvelteKit adapter-static -> build/, output trung gian .svelte-kit/output/client)
CLIENT_DIRS=()
for d in build .svelte-kit/output/client; do [ -d "$d" ] && CLIENT_DIRS+=("$d"); done
[ "${#CLIENT_DIRS[@]}" -gt 0 ] || { echo "FAIL: không thấy thư mục bundle client" >&2; exit 1; }
if grep -rl --include='*.js' 'xyzcompany.supabase.co' "${CLIENT_DIRS[@]}" >/dev/null 2>&1; then
  echo "FAIL: bundle client còn xyzcompany.supabase.co (build thiếu .env?)" >&2; exit 1
fi
if ! grep -rl --include='*.js' "$SB_HOST" "${CLIENT_DIRS[@]}" >/dev/null 2>&1; then
  echo "FAIL: bundle client không chứa host Supabase thật ($SB_HOST)" >&2; exit 1
fi
echo "OK bundle: có $SB_HOST, không còn xyzcompany"

export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"
bun run tauri build --no-bundle --config '{"build":{"beforeBuildCommand":""}}'
ls -la src-tauri/target/release/ | grep -i rustsale || true
