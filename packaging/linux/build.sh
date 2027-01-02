#!/usr/bin/env bash
# Builds the Linux release packages: nsh package --target linux, then .deb, .tar.gz (for the PKGBUILD) and,
# when rpmbuild exists, .rpm.
# Usage: build.sh [out-dir]            (default: <repo>/dist/linux, git-ignored)
# Optional env:
#   RUSTSALE_WORKER     path to a pre-built rsale-rul-worker binary to stage next to the runner (#188)
#   RSALE_WORKER_LIB    path to a pre-built librsale_worker.so shared library to stage next to the runner (#742;
#                       fallback RUSTSALE_WORKER_LIB); if unset and scripts/v4/build-rul-worker-lib.sh exists,
#                       stage_p3_rul_binaries builds it with rul.
#   RSALE_MEDIA_LIB     path to a pre-built librsale_media.so shared library to stage next to the runner (#743;
#                       fallback RUSTSALE_MEDIA_LIB); if unset and scripts/v4/build-rul-media-lib.sh exists,
#                       stage_p3_rul_binaries builds it with rul.
#   RSALE_UTIL_LIB      path to a pre-built librsale_util.so shared library to stage next to the runner (#743;
#                       fallback RUSTSALE_UTIL_LIB); if unset and scripts/v4/build-rul-util-lib.sh exists,
#                       stage_p3_rul_binaries builds it with rul.
#   RSALE_CAMPAIGNS_LIB path to a pre-built librsale_campaigns.so shared library to stage next to the runner (#744;
#                       fallback RUSTSALE_CAMPAIGNS_LIB); if unset and scripts/v4/build-rul-campaigns-lib.sh exists,
#                       stage_p3_rul_binaries builds it with rul.
#   RSALE_FB_POLLER_LIB path to a pre-built librsale_fb_poller.so shared library to stage next to the runner (#744;
#                       fallback RUSTSALE_FB_POLLER_LIB); if unset and scripts/v4/build-rul-fb-poller-lib.sh exists,
#                       stage_p3_rul_binaries builds it with rul.
#   RSALE_LICENSE_LIB   path to a pre-built librsale_license.so shared library to stage next to the runner (#744;
#                       fallback RUSTSALE_LICENSE_LIB); if unset and scripts/v4/build-rul-license-lib.sh exists,
#                       stage_p3_rul_binaries builds it with rul.
#   RUSTSALE_WA_WORKER  path to a pre-built rsale-wa-worker binary to stage next to the runner (#385);
#                       if unset and scripts/v4/build-rul-wa-worker.sh exists, stage_p3_rul_binaries builds it with rul.
#   RUSTSALE_TG_WORKER  path to a pre-built rsale-tg-worker binary to stage next to the runner (#499);
#                       if unset and scripts/v4/build-rul-tg-worker.sh exists, stage_p3_rul_binaries builds it with rul.
#   RSALE_EMAIL_WORKER  path to a pre-built rsale-email-worker binary to stage next to the runner (#571; fallback RUSTSALE_EMAIL_WORKER);
#                       if unset and scripts/v4/build-rul-email-worker.sh exists, stage_p3_rul_binaries builds it with rul.
#   RSALE_WEBHOOK_WORKER path to a pre-built rsale-webhook-worker binary to stage next to the runner (#732; fallback RUSTSALE_WEBHOOK_WORKER);
#                       if unset and scripts/v4/build-rul-webhook-worker.sh exists, stage_p3_rul_binaries builds it with rul.
#   RSALE_KELVOT_SYNC   path to a pre-built rsale-kelvot-sync binary to stage next to the runner (#565);
#                       if unset and scripts/v4/build-rul-kelvot-sync.sh exists, stage_p3_rul_binaries builds it with rul.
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
if [[ -n "${RSALE_WORKER_LIB:-}" && ! -f "$RSALE_WORKER_LIB" ]]; then
  echo "RSALE_WORKER_LIB=$RSALE_WORKER_LIB is not a readable file" >&2
  exit 1
fi
if [[ -n "${RUSTSALE_WORKER_LIB:-}" && ! -f "$RUSTSALE_WORKER_LIB" ]]; then
  echo "RUSTSALE_WORKER_LIB=$RUSTSALE_WORKER_LIB is not a readable file" >&2
  exit 1
fi
if [[ -n "${RSALE_MEDIA_LIB:-}" && ! -f "$RSALE_MEDIA_LIB" ]]; then
  echo "RSALE_MEDIA_LIB=$RSALE_MEDIA_LIB is not a readable file" >&2
  exit 1
fi
if [[ -n "${RUSTSALE_MEDIA_LIB:-}" && ! -f "$RUSTSALE_MEDIA_LIB" ]]; then
  echo "RUSTSALE_MEDIA_LIB=$RUSTSALE_MEDIA_LIB is not a readable file" >&2
  exit 1
fi
if [[ -n "${RSALE_UTIL_LIB:-}" && ! -f "$RSALE_UTIL_LIB" ]]; then
  echo "RSALE_UTIL_LIB=$RSALE_UTIL_LIB is not a readable file" >&2
  exit 1
fi
if [[ -n "${RUSTSALE_UTIL_LIB:-}" && ! -f "$RUSTSALE_UTIL_LIB" ]]; then
  echo "RUSTSALE_UTIL_LIB=$RUSTSALE_UTIL_LIB is not a readable file" >&2
  exit 1
fi
if [[ -n "${RSALE_CAMPAIGNS_LIB:-}" && ! -f "$RSALE_CAMPAIGNS_LIB" ]]; then
  echo "RSALE_CAMPAIGNS_LIB=$RSALE_CAMPAIGNS_LIB is not a readable file" >&2
  exit 1
fi
if [[ -n "${RUSTSALE_CAMPAIGNS_LIB:-}" && ! -f "$RUSTSALE_CAMPAIGNS_LIB" ]]; then
  echo "RUSTSALE_CAMPAIGNS_LIB=$RUSTSALE_CAMPAIGNS_LIB is not a readable file" >&2
  exit 1
fi
if [[ -n "${RSALE_FB_POLLER_LIB:-}" && ! -f "$RSALE_FB_POLLER_LIB" ]]; then
  echo "RSALE_FB_POLLER_LIB=$RSALE_FB_POLLER_LIB is not a readable file" >&2
  exit 1
fi
if [[ -n "${RUSTSALE_FB_POLLER_LIB:-}" && ! -f "$RUSTSALE_FB_POLLER_LIB" ]]; then
  echo "RUSTSALE_FB_POLLER_LIB=$RUSTSALE_FB_POLLER_LIB is not a readable file" >&2
  exit 1
fi
if [[ -n "${RSALE_LICENSE_LIB:-}" && ! -f "$RSALE_LICENSE_LIB" ]]; then
  echo "RSALE_LICENSE_LIB=$RSALE_LICENSE_LIB is not a readable file" >&2
  exit 1
fi
if [[ -n "${RUSTSALE_LICENSE_LIB:-}" && ! -f "$RUSTSALE_LICENSE_LIB" ]]; then
  echo "RUSTSALE_LICENSE_LIB=$RUSTSALE_LICENSE_LIB is not a readable file" >&2
  exit 1
fi
if [[ -n "${RUSTSALE_WA_WORKER:-}" && ! ( -f "$RUSTSALE_WA_WORKER" && -x "$RUSTSALE_WA_WORKER" ) ]]; then
  echo "RUSTSALE_WA_WORKER=$RUSTSALE_WA_WORKER is not an executable file" >&2
  exit 1
fi
if [[ -n "${RUSTSALE_TG_WORKER:-}" && ! ( -f "$RUSTSALE_TG_WORKER" && -x "$RUSTSALE_TG_WORKER" ) ]]; then
  echo "RUSTSALE_TG_WORKER=$RUSTSALE_TG_WORKER is not an executable file" >&2
  exit 1
fi
if [[ -n "${RSALE_EMAIL_WORKER:-}" && ! ( -f "$RSALE_EMAIL_WORKER" && -x "$RSALE_EMAIL_WORKER" ) ]]; then
  echo "RSALE_EMAIL_WORKER=$RSALE_EMAIL_WORKER is not an executable file" >&2
  exit 1
fi
if [[ -n "${RUSTSALE_EMAIL_WORKER:-}" && ! ( -f "$RUSTSALE_EMAIL_WORKER" && -x "$RUSTSALE_EMAIL_WORKER" ) ]]; then
  echo "RUSTSALE_EMAIL_WORKER=$RUSTSALE_EMAIL_WORKER is not an executable file" >&2
  exit 1
fi
if [[ -n "${RSALE_WEBHOOK_WORKER:-}" && ! ( -f "$RSALE_WEBHOOK_WORKER" && -x "$RSALE_WEBHOOK_WORKER" ) ]]; then
  echo "RSALE_WEBHOOK_WORKER=$RSALE_WEBHOOK_WORKER is not an executable file" >&2
  exit 1
fi
if [[ -n "${RUSTSALE_WEBHOOK_WORKER:-}" && ! ( -f "$RUSTSALE_WEBHOOK_WORKER" && -x "$RUSTSALE_WEBHOOK_WORKER" ) ]]; then
  echo "RUSTSALE_WEBHOOK_WORKER=$RUSTSALE_WEBHOOK_WORKER is not an executable file" >&2
  exit 1
fi
if [[ -n "${RSALE_KELVOT_SYNC:-}" && ! ( -f "$RSALE_KELVOT_SYNC" && -x "$RSALE_KELVOT_SYNC" ) ]]; then
  echo "RSALE_KELVOT_SYNC=$RSALE_KELVOT_SYNC is not an executable file" >&2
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

# Stage the Rul worker (#188) and Phase 3/4 pure-Rul binaries (#348/#380/#385/#499/#565/#571: daemon, mcp, cli, fb-poller,
# campaign-scheduler, zalo-worker, license-worker, util-worker, scraper-worker, media-worker, wa-worker, tg-worker, email-worker, kelvot-sync),
# matching build-deb-container.sh / build-arch-container.sh.
if [[ -n "${RUSTSALE_WORKER:-}" ]]; then
  install -m 0755 "$RUSTSALE_WORKER" "$APP_DIR/rsale-rul-worker"
fi
stage_p3_rul_binaries "$APP_DIR"

"$HERE/build-deb.sh" "$APP_DIR" "$OUT"
"$HERE/build-tarball.sh" "$APP_DIR" "$OUT"
if command -v rpmbuild >/dev/null 2>&1; then
  "$HERE/build-rpm.sh" "$APP_DIR" "$OUT"
else
  echo "skip .rpm: rpmbuild not found" >&2
fi
echo "done: $OUT"
