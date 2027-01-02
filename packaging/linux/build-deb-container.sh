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

# A clean copy of the committed files (HEAD; the container runs nsh package with Rust >= 1.97 solely to link external nshm nsh-rul@v0.1.0 — 0 Rust in repo)
# and a copy of nsh's home. All pure-Rul workers (including librsale_{worker,media,util,campaigns,fb_poller,license}.so and rsale-wa-worker) are staged on the host.
WORK="$(mktemp -d)"; # Files written by the container run as root; on a CI runner fall back to sudo, and never let cleanup change the exit code.
trap 'rm -rf "$WORK" 2>/dev/null || sudo -n rm -rf "$WORK" 2>/dev/null || true' EXIT
mkdir -p "$WORK/src" "$OUT"
git -C "$REPO" archive HEAD | tar -C "$WORK/src" -xf -
# The generated config module is git-ignored, so `git archive` does not carry it: run the guard on the host
# (never copy `.env` into the container) and export validated VITE_SUPABASE_* + RUSTSALE_SUPABASE_* by name only.
generate_build_config --out "$WORK/src/app/stores/buildConfig.generated.ts"
export_supabase_env
cp -a "$NSH_HOME" "$WORK/nsh"
# Drop host-compiled ~/.nsh/builds so the container compiles nsh-rul against the target distro's own glibc/GTK4.
rm -rf "$WORK/nsh/builds"
# The compiled sidecar (bun --compile, no distro libraries linked beyond glibc) is built once on the host and copied next to
# the runner inside the container: default_sidecar_path() looks for <runner dir>/cloak-runtime (issue #111).
# The Rul worker (RS-V4 #188), when RUSTSALE_WORKER points at a built rsale-rul-worker: it is copied next to the
# runner and linked as /usr/bin/rsale-rul-worker (a bare command name resolves through PATH; see docs/v4/WORKER_PROTOCOL.md).
mkdir -p "$WORK/worker" "$WORK/p3"
if [[ -n "${RUSTSALE_WORKER:-}" ]]; then
  [[ -x "$RUSTSALE_WORKER" ]] || { echo "RUSTSALE_WORKER=$RUSTSALE_WORKER is not an executable file" >&2; exit 1; }
  install -m 0755 "$RUSTSALE_WORKER" "$WORK/worker/rsale-rul-worker"
fi
# Phase 3/4 pure-Rul binaries (RS-V4 #348/#380/#385): daemon, mcp, cli, pollers, workers, and rsale-wa-worker
# (prebuilt via env or built with rul via scripts/v4/build-rul-*.sh).
stage_p3_rul_binaries "$WORK/p3"
RUSTSALE_GIT_COMMIT="$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo unknown)"
mkdir -p "$WORK/sidecar"
"$HERE/build-sidecar.sh" "$WORK/sidecar"

"$CTR" run --rm -v "$WORK/src:/src" -v "$WORK/nsh:/root/.nsh" -v "$WORK/sidecar:/sidecar:ro" -v "$WORK/worker:/worker:ro" -v "$WORK/p3:/p3:ro" -v "$(cd "$OUT" && pwd):/out" \
  -e RUSTSALE_GIT_COMMIT="$RUSTSALE_GIT_COMMIT" \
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
    packaging/linux/build-deb.sh "$APP_DIR" /out
    chmod -R a+rX /out'
echo "done: $OUT"
