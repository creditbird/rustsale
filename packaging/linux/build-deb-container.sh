#!/usr/bin/env bash
# Builds rustsale_<version>_amd64.deb inside a Debian 13 or Ubuntu 24.04 container, so the runner links that
# distro's glibc and OpenSSL and the package declares that distro's own dependencies (issue #57).
# Usage: build-deb-container.sh <debian:13|ubuntu:24.04> [out-dir]      (default out-dir: <repo>/dist/linux-<tag>)
# Needs podman or docker, a host `nsh` (its install dir is copied in; the binary needs glibc >= 2.39 only),
# and the build-time settings of README.md (VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY) in the environment or .env.
# Never set RUSTSALE_DEMO: a release has no Demo.seed.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BASE="${1:?usage: build-deb-container.sh <debian:13|ubuntu:24.04> [out-dir]}"
TAG="$(printf '%s' "$BASE" | tr ':/' '--')"
OUT="${2:-$REPO/dist/linux-$TAG}"
CTR="${CONTAINER_CLI:-$(command -v podman || command -v docker)}"
NSH_HOME="${NSH_HOME:-$(dirname "$(dirname "$(readlink -f "$(command -v nsh)")")")}"
[[ "${RUSTSALE_DEMO:-}" == "1" ]] && { echo "unset RUSTSALE_DEMO: a release must not carry the demo exports" >&2; exit 1; }
source "$HERE/common.sh"
assert_supabase_settings
[[ -x "$NSH_HOME/bin/nsh" ]] || { echo "no nsh at $NSH_HOME/bin/nsh (set NSH_HOME)" >&2; exit 1; }

IMG="rustsale-deb-build:$TAG"
"$CTR" build -q --build-arg "BASE=$BASE" -t "$IMG" -f "$HERE/container/Containerfile.deb" "$HERE/container"

# A clean copy of the committed files (HEAD; the container builds rustsale-engine and runs nsh package), a copy of nsh's home,
# and a cache volume for cargo's registry and the build output (one per distro, never shared between distros).
WORK="$(mktemp -d)"; # Files written by the container run as root; on a CI runner fall back to sudo, and never let cleanup change the exit code.
trap 'rm -rf "$WORK" 2>/dev/null || sudo -n rm -rf "$WORK" 2>/dev/null || true' EXIT
mkdir -p "$WORK/src" "$OUT"
git -C "$REPO" archive HEAD | tar -C "$WORK/src" -xf -
# The generated config module is git-ignored, so `git archive` does not carry it: run the guard on the host
# (never copy `.env` into the container) and export validated VITE_SUPABASE_* + RUSTSALE_SUPABASE_* by name only.
generate_build_config --out "$WORK/src/app/stores/buildConfig.generated.ts"
export_supabase_env
cp -a "$NSH_HOME" "$WORK/nsh"
# The compiled sidecar (bun --compile, no distro libraries linked beyond glibc) is built once on the host and copied next to
# the runner inside the container: default_sidecar_path() looks for <runner dir>/cloak-runtime (issue #111).
# The Rul worker (RS-V4 #188), when RUSTSALE_WORKER points at a built rustsale-rul-worker: it is copied next to the
# runner and linked as /usr/bin/rustsale-rul-worker (a bare command name resolves through PATH; see docs/v4/WORKER_PROTOCOL.md).
mkdir -p "$WORK/worker" "$WORK/p3"
if [[ -n "${RUSTSALE_WORKER:-}" ]]; then
  [[ -x "$RUSTSALE_WORKER" ]] || { echo "RUSTSALE_WORKER=$RUSTSALE_WORKER is not an executable file" >&2; exit 1; }
  install -m 0755 "$RUSTSALE_WORKER" "$WORK/worker/rustsale-rul-worker"
fi
# Phase 3 Rul binaries (RS-V4 #348): rustsale-daemon, rustsale-mcp, rustsale-cli (prebuilt via env or built with rul).
stage_p3_rul_binaries "$WORK/p3"
# The engine sidecar (RS-V4 #182): when RUSTSALE_ENGINE is pre-supplied, copy it in; otherwise build and verify
# it inside the $BASE container so it uses Containerfile.deb's pinned Rust toolchain (1.98.1) and links strictly
# against $BASE's own glibc and system libraries (never inheriting host glibc symbols).
mkdir -p "$WORK/engine"
if [[ -n "${RUSTSALE_ENGINE:-}" ]]; then
  [[ -x "$RUSTSALE_ENGINE" ]] || { echo "RUSTSALE_ENGINE=$RUSTSALE_ENGINE is not an executable file" >&2; exit 1; }
  install -m 0755 "$RUSTSALE_ENGINE" "$WORK/engine/rustsale-engine"
fi
RUSTSALE_GIT_COMMIT="$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo unknown)"
mkdir -p "$WORK/sidecar"
"$HERE/build-sidecar.sh" "$WORK/sidecar"
VOL="rustsale-deb-cache-$TAG"
"$CTR" volume exists "$VOL" 2>/dev/null || "$CTR" volume create "$VOL" >/dev/null

"$CTR" run --rm -v "$WORK/src:/src" -v "$WORK/nsh:/root/.nsh" -v "$WORK/sidecar:/sidecar:ro" -v "$WORK/worker:/worker:ro" -v "$WORK/p3:/p3:ro" -v "$WORK/engine:/engine:ro" -v "$VOL:/cache" -v "$(cd "$OUT" && pwd):/out" \
  -e CARGO_TARGET_DIR=/cache/target -e CARGO_HOME=/cache/cargo -e RUSTUP_HOME=/opt/rustup -e RUSTSALE_GIT_COMMIT="$RUSTSALE_GIT_COMMIT" \
  -e VITE_SUPABASE_URL -e VITE_SUPABASE_ANON_KEY -e RUSTSALE_SUPABASE_URL -e RUSTSALE_SUPABASE_ANON_KEY -e RUSTSALE_DEV_BUILD -e CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}" \
  -w /src "$IMG" bash -euo pipefail -c '
    export PATH=/root/.nsh/bin:/opt/cargo/bin:$PATH
    ENGINE_BIN=""
    if [ -f /engine/rustsale-engine ]; then
      ENGINE_BIN=/engine/rustsale-engine
    elif [ -x scripts/v4/package-engine.sh ]; then
      ENGINE_DIR="$(CARGO_TARGET_DIR=/cache/engine-target scripts/v4/package-engine.sh /tmp/engine-pkg)"
      scripts/v4/verify-engine.sh "$ENGINE_DIR"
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
    packaging/linux/build-deb.sh "$APP_DIR" /out
    chmod -R a+rX /out'
echo "done: $OUT"
