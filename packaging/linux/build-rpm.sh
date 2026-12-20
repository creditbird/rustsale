#!/usr/bin/env bash
# Builds rsale-<version>-<release>.x86_64.rpm from an `nsh package --target linux` output directory. Needs rpmbuild.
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
# Post-#380/#385: license auth and Supabase config live in rsale-license-worker (pure Rul).
if [[ -x "$SRC/rsale-license-worker" ]]; then
  assert_supabase_baked "$SRC/rsale-license-worker"
else
  assert_supabase_baked "$(find_runner "$SRC")"
fi
tar --owner=0 --group=0 --numeric-owner -czf "$WORK/rpmbuild/SOURCES/rsale-root.tar.gz" -C "$WORK/root" .
# RS #502: the glibc floor is what the runner really needs (newest GLIBC_ symbol), as the .deb gets from dpkg-shlibdeps.
GLIBC_MIN="$(min_glibc "$(find_runner "$SRC")")"
[[ -n "$GLIBC_MIN" ]] || { echo "cannot read the glibc floor of the runner (readelf -V found no GLIBC_ symbol)" >&2; exit 1; }
rpmbuild -bb --define "_topdir $WORK/rpmbuild" --define "pkg_version $VERSION" --define "pkg_release $(pkg_release)" \
  --define "glibc_min $GLIBC_MIN" "$HERE/rsale.spec" >/dev/null
cp "$WORK"/rpmbuild/RPMS/*/*.rpm "$OUT/"
ls "$OUT"/*.rpm
