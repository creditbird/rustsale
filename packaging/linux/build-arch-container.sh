#!/usr/bin/env bash
# Builds rustsale-v4-<version>-<pkgrel>-x86_64.pkg.tar.zst (Arch/CachyOS) inside an archlinux container with makepkg, so the
# runner links Arch's own glibc/OpenSSL/GTK4/WebKitGTK and pacman gets matching dependencies.
# Usage: build-arch-container.sh [out-dir]      (default out-dir: <repo>/dist/linux-archlinux)
# Same inputs as build-deb-container.sh: a host `nsh` (NSH_HOME), VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY, optional RUSTSALE_WORKER.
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
mkdir -p "$WORK/worker" "$WORK/p3" "$WORK/engine" "$WORK/sidecar"
if [[ -n "${RUSTSALE_WORKER:-}" ]]; then
  [[ -x "$RUSTSALE_WORKER" ]] || { echo "RUSTSALE_WORKER=$RUSTSALE_WORKER is not an executable file" >&2; exit 1; }
  install -m 0755 "$RUSTSALE_WORKER" "$WORK/worker/rustsale-rul-worker"
fi
# Phase 3 Rul binaries (RS-V4 #348): rustsale-daemon, rustsale-mcp, rustsale-cli (prebuilt via env or built with rul).
stage_p3_rul_binaries "$WORK/p3"
if [[ -n "${RUSTSALE_ENGINE:-}" ]]; then
  [[ -x "$RUSTSALE_ENGINE" ]] || { echo "RUSTSALE_ENGINE=$RUSTSALE_ENGINE is not an executable file" >&2; exit 1; }
  install -m 0755 "$RUSTSALE_ENGINE" "$WORK/engine/rustsale-engine"
fi
RUSTSALE_GIT_COMMIT="$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo unknown)"
"$HERE/build-sidecar.sh" "$WORK/sidecar"
VOL="${ARCH_CACHE_VOLUME:-rustsale-arch-cache}"
"$CTR" volume exists "$VOL" 2>/dev/null || "$CTR" volume create "$VOL" >/dev/null
VERSION="${PKG_VERSION:-$(app_version)}"

"$CTR" run --rm -v "$WORK/src:/src" -v "$WORK/nsh:/root/.nsh" -v "$WORK/sidecar:/sidecar:ro" -v "$WORK/worker:/worker:ro" -v "$WORK/p3:/p3:ro" -v "$WORK/engine:/engine:ro" -v "$VOL:/cache" -v "$(cd "$OUT" && pwd):/out" \
  -e CARGO_TARGET_DIR=/cache/target -e CARGO_HOME=/cache/cargo -e RUSTUP_HOME=/opt/rustup -e PKG_VERSION="$VERSION" -e RUSTSALE_GIT_COMMIT="$RUSTSALE_GIT_COMMIT" \
  -e VITE_SUPABASE_URL -e VITE_SUPABASE_ANON_KEY -e RUSTSALE_SUPABASE_URL -e RUSTSALE_SUPABASE_ANON_KEY -e RUSTSALE_DEV_BUILD -e CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}" \
  -w /src "$IMG" bash -euo pipefail -c '
    export PATH=/root/.nsh/bin:/opt/cargo/bin:$PATH
    ENGINE_BIN=""
    if [ -f /engine/rustsale-engine ]; then
      ENGINE_BIN=/engine/rustsale-engine
    elif [ -x scripts/v4/package-engine.sh ]; then
      ENGINE_DIR="$(CARGO_TARGET_DIR=/cache/engine-target scripts/v4/package-engine.sh /tmp/engine-pkg)"
      if command -v python3 >/dev/null 2>&1; then
        scripts/v4/verify-engine.sh "$ENGINE_DIR"
      else
        (cd "$ENGINE_DIR" && sha256sum -c SHA256SUMS >&2)
      fi
      ENGINE_BIN="$ENGINE_DIR/linux-x86_64/rustsale-engine"
    fi
    rm -rf /out/nsh && (cd app && nsh package --target linux -o /out/nsh)
    APP_DIR="$(find /out/nsh -mindepth 1 -maxdepth 1 -type d | head -n1)"
    install -m 0755 /sidecar/cloak-runtime "$APP_DIR/cloak-runtime"
    if [ -f /worker/rustsale-rul-worker ]; then install -m 0755 /worker/rustsale-rul-worker "$APP_DIR/rustsale-rul-worker"; fi
    for p3bin in rustsale-daemon rustsale-mcp rustsale-cli rustsale-fb-poller rustsale-campaign-scheduler rustsale-zalo-worker rustsale-license-worker rustsale-util-worker rustsale-scraper-worker rustsale-media-worker; do
      if [ -f "/p3/$p3bin" ]; then install -m 0755 "/p3/$p3bin" "$APP_DIR/$p3bin"; fi
    done
    if [ -n "$ENGINE_BIN" ]; then install -m 0755 "$ENGINE_BIN" "$APP_DIR/rustsale-engine"; fi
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
