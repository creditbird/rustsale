#!/usr/bin/env bash
# RS-V4 W0-cfg (#169), plan condition 9: proves in CI that the build path FAILS on a secret key.
# Runs the real Linux packaging entry (`packaging/linux/build.sh`) with fixture keys that are made up here (never real keys):
# it must exit non-zero, leave no generated config module, never reach `nsh package` (no output directory), say why by
# variable name, and never echo the key. A stale module from an earlier valid run must be deleted by the failing run (Alice R1).
# Positive control: a valid anon key makes the generator succeed, so the failures above are not a broken script.
# Usage: scripts/v4/build-config/ci-fail-on-secret.sh        (needs bun; no nsh, no cargo). It deletes app/stores/buildConfig.generated.ts on exit.
set -uo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
MODULE="$REPO/app/stores/buildConfig.generated.ts"
GEN="$REPO/scripts/v4/build-config/build-config.ts"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"; rm -f "$MODULE"' EXIT
URL="https://fixture.supabase.co"
b64url() { printf '%s' "$1" | base64 -w0 | tr '+/' '-_' | tr -d '='; }
jwt() { printf '%s.%s.fake-signature' "$(b64url '{"alg":"HS256","typ":"JWT"}')" "$(b64url "$1")"; }
SECRET="sb_secret_ci_fixture_not_a_real_key"
SERVICE="$(jwt '{"role":"service_role"}')"
ANON="$(jwt '{"role":"anon"}')"
fails=0
note() { printf '%s\n' "$*"; }
bad() { note "FAIL: $*"; fails=$((fails + 1)); }

# expect_blocked <label> <expected message fragment> <key> -- <command...>
expect_blocked() {
  local label="$1" frag="$2" key="$3"; shift 4
  mkdir -p "$(dirname "$MODULE")"; echo "// stale module from an earlier valid run" > "$MODULE"
  rm -rf "$WORK/out"
  env -i PATH="$PATH" HOME="$WORK" VITE_SUPABASE_URL="$URL" VITE_SUPABASE_ANON_KEY="$key" "$@" > "$WORK/log" 2>&1
  local code=$?
  if (( code == 0 )); then bad "$label: exited 0, expected a non-zero exit"; else note "ok: $label: exit $code"; fi
  [[ ! -e "$MODULE" ]] && note "ok: $label: no generated module (the stale one was deleted)" || bad "$label: a generated module is still there"
  [[ ! -e "$WORK/out" ]] && note "ok: $label: nsh package never ran (no output directory)" || bad "$label: the packaging step went on"
  grep -qF -- "$frag" "$WORK/log" && note "ok: $label: names the problem" || bad "$label: message does not contain: $frag"
  if grep -qF -- "$key" "$WORK/log"; then bad "$label: the key was echoed"; else note "ok: $label: the key is not in the output"; fi
}

blocked_msg="VITE_SUPABASE_ANON_KEY is not a public key"
expect_blocked "sb_secret_ key, packaging path" "$blocked_msg" "$SECRET" -- "$REPO/packaging/linux/build.sh" "$WORK/out"
expect_blocked "service_role JWT, packaging path" "$blocked_msg" "$SERVICE" -- "$REPO/packaging/linux/build.sh" "$WORK/out"
expect_blocked "sb_secret_ key, dev profile (no --release)" "$blocked_msg" "$SECRET" -- bun "$GEN"
expect_blocked "service_role JWT, RUSTSALE_DEV_BUILD=1" "$blocked_msg" "$SERVICE" -- env RUSTSALE_DEV_BUILD=1 bun "$GEN" --release
expect_blocked "quoted + commented secret key in the environment" "$blocked_msg" "\"$SECRET\" # rotated" -- bun "$GEN" --release

# a secret key hidden in a .env file (exported, quoted, commented)
mkdir -p "$WORK/root/app/stores"; echo "// stale" > "$WORK/root/app/stores/buildConfig.generated.ts"
printf 'VITE_SUPABASE_URL=%s\nexport VITE_SUPABASE_ANON_KEY="%s" # rotated\n' "$URL" "$SECRET" > "$WORK/root/.env"
env -i PATH="$PATH" HOME="$WORK" bun "$GEN" --release --root "$WORK/root" > "$WORK/log" 2>&1; code=$?
(( code != 0 )) && note "ok: secret key in .env: exit $code" || bad "secret key in .env: exited 0"
[[ ! -e "$WORK/root/app/stores/buildConfig.generated.ts" ]] && note "ok: secret key in .env: no generated module" || bad "secret key in .env: module left behind"
grep -qF -- "$SECRET" "$WORK/log" && bad "secret key in .env: the key was echoed" || note "ok: secret key in .env: the key is not in the output"

# release without any settings stops; with RUSTSALE_DEV_BUILD=1 it passes on purpose
rm -f "$MODULE"
env -i PATH="$PATH" HOME="$WORK" bun "$GEN" --release > "$WORK/log" 2>&1; code=$?
(( code != 0 )) && [[ ! -e "$MODULE" ]] && note "ok: release without settings: exit $code, no module" || bad "release without settings did not stop"

# positive control: a valid anon key passes and writes the module
rm -f "$MODULE"
env -i PATH="$PATH" HOME="$WORK" VITE_SUPABASE_URL="$URL" VITE_SUPABASE_ANON_KEY="$ANON" bun "$GEN" --release > "$WORK/log" 2>&1; code=$?
(( code == 0 )) && [[ -f "$MODULE" ]] && note "ok: valid anon key: exit 0, module written (positive control)" || bad "valid anon key: expected exit 0 and a module"
grep -qF -- "$ANON" "$WORK/log" && bad "valid anon key: the key was printed" || note "ok: valid anon key: the key is not in the output"

if (( fails > 0 )); then echo "fail-on-secret: $fails check(s) failed"; exit 1; fi
echo "fail-on-secret: all checks passed"
