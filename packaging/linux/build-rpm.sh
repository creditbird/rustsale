#!/usr/bin/env bash
# Builds rustsale-v4-<version>-1.x86_64.rpm from an `nsh package --target linux` output directory. Needs rpmbuild.
# Usage: build-rpm.sh <nsh-output-dir> <out-dir>
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

SRC="${1:?usage: build-rpm.sh <nsh-output-dir> <out-dir>}"
OUT="${2:?usage: build-rpm.sh <nsh-output-dir> <out-dir>}"
VERSION="${PKG_VERSION:-$(app_version)}"
command -v rpmbuild >/dev/null 2>&1 || { echo "rpmbuild not found (install rpm-build, or run this in a Fedora container)" >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/root" "$WORK/rpmbuild/SOURCES" "$OUT"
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
tar --owner=0 --group=0 --numeric-owner -czf "$WORK/rpmbuild/SOURCES/rustsale-v4-root.tar.gz" -C "$WORK/root" .
rpmbuild -bb --define "_topdir $WORK/rpmbuild" --define "pkg_version $VERSION" --define "pkg_release $(pkg_release)" "$HERE/rustsale.spec" >/dev/null
cp "$WORK"/rpmbuild/RPMS/*/*.rpm "$OUT/"
ls "$OUT"/*.rpm
