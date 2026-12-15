#!/usr/bin/env bash
# Builds the Linux release packages: nsh package --target linux, then .deb, .tar.gz (for the PKGBUILD) and,
# when rpmbuild exists, .rpm.
# Usage: build.sh [out-dir]            (default: <repo>/dist/linux, git-ignored)
# Optional env:
#   RUSTSALE_WORKER   path to a pre-built rustsale-rul-worker binary to stage next to the runner (#188)
#   RUSTSALE_ENGINE   path to a pre-built rustsale-engine binary to stage next to the runner (#182);
#                     if unset and scripts/v4/package-engine.sh exists, builds and verifies it on the host.
# Build settings (not committed, see README.md): VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY from the
# environment or an uncommitted .env at the repo root; without them the build stops (issue #88) unless
# RUSTSALE_DEV_BUILD=1 (a demo package that cannot log in). Never set RUSTSALE_DEMO here: a release has no Demo.seed.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

OUT="${1:-$REPO/dist/linux}"
if [[ "${RUSTSALE_DEMO:-}" == "1" ]]; then
  echo "RUSTSALE_DEMO=1 is set: a release must not carry the demo exports; unset it" >&2
  exit 1
fi
if [[ -n "${RUSTSALE_WORKER:-}" && ! ( -f "$RUSTSALE_WORKER" && -x "$RUSTSALE_WORKER" ) ]]; then
  echo "RUSTSALE_WORKER=$RUSTSALE_WORKER is not an executable file" >&2
  exit 1
fi
if [[ -n "${RUSTSALE_ENGINE:-}" && ! ( -f "$RUSTSALE_ENGINE" && -x "$RUSTSALE_ENGINE" ) ]]; then
  echo "RUSTSALE_ENGINE=$RUSTSALE_ENGINE is not an executable file" >&2
  exit 1
fi
assert_supabase_settings
generate_build_config
export_supabase_env
mkdir -p "$OUT"
NSH_OUT="$OUT/nsh"
rm -rf "$NSH_OUT"
(cd "$REPO/app" && nsh package --target linux -o "$NSH_OUT")

# nsh writes the app directory (runner + bundle + .desktop) next to a .tar.gz of it.
APP_DIR="$(find "$NSH_OUT" -mindepth 1 -maxdepth 1 -type d | head -n1)"
[[ -n "$APP_DIR" ]] || { echo "nsh package produced no app directory in $NSH_OUT" >&2; exit 1; }

# The sidecar goes next to the runner, where default_sidecar_path() looks (issue #111); stage_tree refuses a tree without it.
"$HERE/build-sidecar.sh" "$APP_DIR"

# Stage the Rul worker (#188), Phase 3/4 Rul binaries (#348/#380: daemon, mcp, cli, fb-poller, campaign-scheduler,
# zalo-worker, license-worker, util-worker, scraper-worker, media-worker), and WhatsApp-only engine sidecar (#182/#380),
# matching build-deb-container.sh / build-arch-container.sh.
if [[ -n "${RUSTSALE_WORKER:-}" ]]; then
  install -m 0755 "$RUSTSALE_WORKER" "$APP_DIR/rustsale-rul-worker"
fi
stage_p3_rul_binaries "$APP_DIR"
if [[ -n "${RUSTSALE_ENGINE:-}" ]]; then
  install -m 0755 "$RUSTSALE_ENGINE" "$APP_DIR/rustsale-engine"
elif [[ -x "$REPO/scripts/v4/package-engine.sh" ]]; then
  ENGINE_SCRATCH="$(mktemp -d)"
  trap 'rm -rf "$ENGINE_SCRATCH"' EXIT
  ENGINE_DIR="$("$REPO/scripts/v4/package-engine.sh" "$ENGINE_SCRATCH/engine-pkg")"
  if [[ -x "$REPO/scripts/v4/verify-engine.sh" ]] && command -v python3 >/dev/null 2>&1; then
    "$REPO/scripts/v4/verify-engine.sh" "$ENGINE_DIR"
  else
    (cd "$ENGINE_DIR" && sha256sum -c SHA256SUMS >&2)
  fi
  install -m 0755 "$ENGINE_DIR/linux-x86_64/rustsale-engine" "$APP_DIR/rustsale-engine"
fi

"$HERE/build-deb.sh" "$APP_DIR" "$OUT"
"$HERE/build-tarball.sh" "$APP_DIR" "$OUT"
if command -v rpmbuild >/dev/null 2>&1; then
  "$HERE/build-rpm.sh" "$APP_DIR" "$OUT"
else
  echo "skip .rpm: rpmbuild not found" >&2
fi
echo "done: $OUT"
