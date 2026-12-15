#!/usr/bin/env bash
# Makes the tarball the PKGBUILD installs from: the staged install tree under root/.
# Usage: build-tarball.sh <nsh-output-dir> <out-dir>   (writes <out-dir>/rustsale-<version>-linux-x86_64.tar.gz)
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

SRC="${1:?usage: build-tarball.sh <nsh-output-dir> <out-dir>}"
OUT="${2:?usage: build-tarball.sh <nsh-output-dir> <out-dir>}"
VERSION="${PKG_VERSION:-$(app_version)}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/root" "$OUT"
stage_tree "$SRC" "$WORK/root"
assert_no_demo "$(find_runner "$SRC")"
# Post-#380: license auth and Supabase config move to rustsale-license-worker (Rul).
if [[ -x "$SRC/rustsale-license-worker" ]]; then
  assert_supabase_baked "$SRC/rustsale-license-worker"
elif [[ -x "$SRC/rustsale-engine" ]]; then
  echo "note: skipping assert_supabase_baked (rustsale-license-worker not staged on this ref yet)" >&2
else
  assert_supabase_baked "$(find_runner "$SRC")"
fi
TAR="$OUT/${PKG_NAME}-${VERSION}-linux-x86_64.tar.gz"
tar --owner=0 --group=0 --numeric-owner -czf "$TAR" -C "$WORK" root
echo "$TAR"
