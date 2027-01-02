#!/usr/bin/env bash
# Builds rsale_<version>-<pkgrel>_amd64.deb from an `nsh package --target linux` output directory.
# Usage: build-deb.sh <nsh-output-dir> <out-dir>
# Uses dpkg-deb when present, otherwise assembles the archive with ar and tar (no Debian host needed).
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

SRC="${1:?usage: build-deb.sh <nsh-output-dir> <out-dir>}"
OUT="${2:?usage: build-deb.sh <nsh-output-dir> <out-dir>}"
VERSION="${PKG_VERSION:-$(deb_version)}"
MAINTAINER="${MAINTAINER:-RSale Packagers <packaging@rustsale.invalid>}"
ARCH=amd64

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
ROOT="$WORK/root"
mkdir -p "$ROOT" "$OUT"
stage_tree "$SRC" "$ROOT"
assert_no_demo "$(find_runner "$SRC")"
# Post-#380/#385/#744: license auth and Supabase config live in rsale-license-worker and librsale_license.so (pure Rul).
if [[ -x "$SRC/rsale-license-worker" ]]; then
  assert_supabase_baked "$SRC/rsale-license-worker"
else
  assert_supabase_baked "$(find_runner "$SRC")"
fi
if [[ -f "$SRC/librsale_license.so" ]]; then
  assert_supabase_baked "$SRC/librsale_license.so"
fi

RUNNER="$(find_runner "$SRC")"
if command -v dpkg-shlibdeps >/dev/null 2>&1; then
  # On a Debian or Ubuntu host (the container of build-deb-container.sh) the dependencies come from the distro's
  # own shlibs data: libc6 (>= <the glibc that built it>), libssl3t64, libgtk-4-1, ...
  DEPENDS="$(shlibs_depends "$RUNNER" "$WORK" \
    "$SRC/rsale-rul-worker" \
    "$SRC/librsale_worker.so" \
    "$SRC/librsale_media.so" \
    "$SRC/librsale_util.so" \
    "$SRC/librsale_campaigns.so" \
    "$SRC/librsale_fb_poller.so" \
    "$SRC/librsale_license.so" \
    "$SRC/rsale-wa-worker" \
    "$SRC/rsale-tg-worker" \
    "$SRC/rsale-email-worker" \
    "$SRC/rsale-webhook-worker" \
    "$SRC/rsale-daemon" \
    "$SRC/rsale-mcp" \
    "$SRC/rsale-cli" \
    "$SRC/rsale-fb-poller" \
    "$SRC/rsale-campaign-scheduler" \
    "$SRC/rsale-zalo-worker" \
    "$SRC/rsale-license-worker" \
    "$SRC/rsale-util-worker" \
    "$SRC/rsale-scraper-worker" \
    "$SRC/rsale-media-worker" \
    "$SRC/rsale-kelvot-sync")"
  # The Rul AOT binaries have no section headers, so dpkg-shlibdeps skips them silently: declare libsqlite3-0, zlib1g and libgdk-pixbuf-2.0-0 by hand.
  case "$DEPENDS" in *libsqlite3-0*) ;; *) DEPENDS="$DEPENDS, libsqlite3-0" ;; esac
  case "$DEPENDS" in *zlib1g*) ;; *) DEPENDS="$DEPENDS, zlib1g" ;; esac
  case "$DEPENDS" in *libgdk-pixbuf-2.0-0*) ;; *) DEPENDS="$DEPENDS, libgdk-pixbuf-2.0-0" ;; esac
else
  # No dpkg tooling (Arch, for example): name the libraries by hand, with the glibc floor read from the runner.
  # Since NSH v0.10.1 (PR #5650), WebKitGTK 6.0 is lazily dlopen'd on demand and is no longer DT_NEEDED.
  warn_needed "$RUNNER"
  GLIBC="$(min_glibc "$RUNNER")"
  DEPENDS="libgtk-4-1 (>= $GTK_MIN), libsqlite3-0, zlib1g, libgdk-pixbuf-2.0-0"
  [[ -n "$GLIBC" ]] && DEPENDS="libc6 (>= $GLIBC), $DEPENDS"
fi

INSTALLED_KB="$(du -sk "$ROOT" | cut -f1)"
mkdir -p "$ROOT/DEBIAN"
cat > "$ROOT/DEBIAN/control" <<CONTROL
Package: $PKG_NAME
Version: $VERSION
Section: web
Priority: optional
Architecture: $ARCH
Depends: $DEPENDS
Provides: rustsale-v4
Conflicts: rustsale-v4
Replaces: rustsale-v4
Breaks: rustsale-v4
Recommends: libsecret-tools, webp-pixbuf-loader
Suggests: libwebkitgtk-6.0-4
Installed-Size: $INSTALLED_KB
Maintainer: $MAINTAINER
Description: RSale, sales CRM for customer conversations and outreach
 Native (GTK 4) desktop app with its own directory, command,
 desktop entry and icon.
CONTROL
(cd "$ROOT" && find . -path ./DEBIAN -prune -o -type f -print0 | sort -z | xargs -0 md5sum | sed 's# \./# #' > DEBIAN/md5sums)

DEB="$OUT/${PKG_NAME}_${VERSION}_${ARCH}.deb"
rm -f "$DEB"
if command -v dpkg-deb >/dev/null 2>&1; then
  dpkg-deb --root-owner-group -Zgzip --build "$ROOT" "$DEB" >/dev/null
else
  OWN=(--owner=0 --group=0 --numeric-owner)
  (cd "$ROOT/DEBIAN" && tar "${OWN[@]}" -czf "$WORK/control.tar.gz" ./control ./md5sums)
  (cd "$ROOT" && tar "${OWN[@]}" --exclude=./DEBIAN -czf "$WORK/data.tar.gz" .)
  printf '2.0\n' > "$WORK/debian-binary"
  (cd "$WORK" && ar rc "$DEB" debian-binary control.tar.gz data.tar.gz)
fi
echo "$DEB"
