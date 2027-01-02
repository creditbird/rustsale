#!/usr/bin/env bash
# Builds rsale-<version>-<pkgrel>-x86_64.pkg.tar.zst (Arch/CachyOS) inside an archlinux container with makepkg, so the
# runner links Arch's own glibc/OpenSSL/GTK4/WebKitGTK and pacman gets matching dependencies.
# Usage: build-arch-container.sh [out-dir]      (default out-dir: <repo>/dist/linux-archlinux)
# Same inputs as build-deb-container.sh: a host `nsh` (NSH_HOME), VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY, optional RUSTSALE_WORKER / RSALE_{WORKER,MEDIA,UTIL,CAMPAIGNS,FB_POLLER,LICENSE}_LIB.
# Never set RUSTSALE_DEMO: a release has no Demo.seed.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
OUT="${1:-$REPO/dist/linux-archlinux}"
CTR="${CONTAINER_CLI:-$(command -v podman || command -v docker)}"
NSH_HOME="${NSH_HOME:-$(dirname "$(dirname "$(readlink -f "$(command -v nsh)")")")}"
[[ "${RUSTSALE_DEMO:-}" == "1" ]] && { echo "unset RUSTSALE_DEMO: a release must not carry the demo exports" >&2; exit 1; }
source "$HERE/common.sh"
assert_supabase_settings
[[ -x "$NSH_HOME/bin/nsh" ]] || { echo "no nsh at $NSH_HOME/bin/nsh (set NSH_HOME)" >&2; exit 1; }

IMG="rustsale-arch-build:latest"
"$CTR" build -q -t "$IMG" -f "$HERE/container/Containerfile.arch" "$HERE/container"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK" 2>/dev/null || sudo -n rm -rf "$WORK" 2>/dev/null || true' EXIT
mkdir -p "$WORK/src" "$OUT"
git -C "$REPO" archive HEAD | tar -C "$WORK/src" -xf -
generate_build_config --out "$WORK/src/app/stores/buildConfig.generated.ts"
export_supabase_env
cp -a "$NSH_HOME" "$WORK/nsh"
# Drop host-compiled ~/.nsh/builds so the container compiles nsh-rul against Arch's own glibc/GTK4.
rm -rf "$WORK/nsh/builds"
mkdir -p "$WORK/worker" "$WORK/p3" "$WORK/sidecar"
if [[ -n "${RUSTSALE_WORKER:-}" ]]; then
  [[ -x "$RUSTSALE_WORKER" ]] || { echo "RUSTSALE_WORKER=$RUSTSALE_WORKER is not an executable file" >&2; exit 1; }
  install -m 0755 "$RUSTSALE_WORKER" "$WORK/worker/rsale-rul-worker"
fi
# Phase 3/4 pure-Rul binaries (RS-V4 #348/#380/#385): daemon, mcp, cli, pollers, workers, and rsale-wa-worker.
stage_p3_rul_binaries "$WORK/p3"
RUSTSALE_GIT_COMMIT="$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo unknown)"
"$HERE/build-sidecar.sh" "$WORK/sidecar"
VERSION="${PKG_VERSION:-$(app_version)}"

"$CTR" run --rm -v "$WORK/src:/src" -v "$WORK/nsh:/root/.nsh" -v "$WORK/sidecar:/sidecar:ro" -v "$WORK/worker:/worker:ro" -v "$WORK/p3:/p3:ro" -v "$(cd "$OUT" && pwd):/out" \
  -e PKG_VERSION="$VERSION" -e RUSTSALE_GIT_COMMIT="$RUSTSALE_GIT_COMMIT" \
  -e VITE_SUPABASE_URL -e VITE_SUPABASE_ANON_KEY -e RSALE_SUPABASE_URL -e RSALE_SUPABASE_ANON_KEY -e RUSTSALE_SUPABASE_URL -e RUSTSALE_SUPABASE_ANON_KEY -e RUSTSALE_DEV_BUILD \
  -w /src "$IMG" bash -euo pipefail -c '
    export PATH=/root/.nsh/bin:$PATH
    rm -rf /out/nsh && (cd app && nsh package --target linux -o /out/nsh)
    APP_DIR="$(find /out/nsh -mindepth 1 -maxdepth 1 -type d | head -n1)"
    install -m 0755 /sidecar/cloak-runtime "$APP_DIR/cloak-runtime"
    if [ -f /worker/rsale-rul-worker ]; then install -m 0755 /worker/rsale-rul-worker "$APP_DIR/rsale-rul-worker"; fi
    for p3lib in librsale_worker.so librsale_media.so librsale_util.so librsale_campaigns.so librsale_fb_poller.so librsale_license.so; do
      if [ -f "/p3/$p3lib" ]; then install -m 0755 "/p3/$p3lib" "$APP_DIR/$p3lib"; fi
    done
    for p3bin in rsale-daemon rsale-mcp rsale-cli rsale-fb-poller rsale-campaign-scheduler rsale-zalo-worker rsale-license-worker rsale-util-worker rsale-scraper-worker rsale-media-worker rsale-wa-worker rsale-tg-worker rsale-email-worker rsale-webhook-worker rsale-kelvot-sync; do
      if [ -f "/p3/$p3bin" ]; then install -m 0755 "/p3/$p3bin" "$APP_DIR/$p3bin"; fi
    done
    mkdir -p /home/builder/pkg
    packaging/linux/build-tarball.sh "$APP_DIR" /home/builder/pkg
    cp packaging/linux/PKGBUILD /home/builder/pkg/PKGBUILD
    sed -i "s/^pkgver=.*/pkgver=$PKG_VERSION/" /home/builder/pkg/PKGBUILD
    chown -R builder:builder /home/builder/pkg
    su builder -c "cd /home/builder/pkg && makepkg -f --nodeps --noconfirm"
    cp /home/builder/pkg/*.pkg.tar.zst /out/
    rm -rf /out/nsh
    chmod -R a+rX /out'
echo "done: $OUT"
ls -l "$OUT"
