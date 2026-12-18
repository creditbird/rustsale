#!/usr/bin/env bash
# Builds rustsale-v4_<version>-<pkgrel>_amd64.deb from an `nsh package --target linux` output directory.
# Usage: build-deb.sh <nsh-output-dir> <out-dir>
# Uses dpkg-deb when present, otherwise assembles the archive with ar and tar (no Debian host needed).
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

SRC="${1:?usage: build-deb.sh <nsh-output-dir> <out-dir>}"
OUT="${2:?usage: build-deb.sh <nsh-output-dir> <out-dir>}"
VERSION="${PKG_VERSION:-$(deb_version)}"
MAINTAINER="${MAINTAINER:-RustSale Packagers <packaging@rustsale.invalid>}"
ARCH=amd64

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
ROOT="$WORK/root"
mkdir -p "$ROOT" "$OUT"
stage_tree "$SRC" "$ROOT"
assert_no_demo "$(find_runner "$SRC")"
# Post-#380/#385: license auth and Supabase config live in rustsale-license-worker (pure Rul).
if [[ -x "$SRC/rustsale-license-worker" ]]; then
  assert_supabase_baked "$SRC/rustsale-license-worker"
else
  assert_supabase_baked "$(find_runner "$SRC")"
fi

RUNNER="$(find_runner "$SRC")"
if command -v dpkg-shlibdeps >/dev/null 2>&1; then
  # On a Debian or Ubuntu host (the container of build-deb-container.sh) the dependencies come from the distro's
  # own shlibs data: libc6 (>= <the glibc that built it>), libssl3t64, libgtk-4-1, ...
  DEPENDS="$(shlibs_depends "$RUNNER" "$WORK" \
    "$SRC/rustsale-rul-worker" \
    "$SRC/rustsale-wa-worker" \
    "$SRC/rustsale-daemon" \
    "$SRC/rustsale-mcp" \
    "$SRC/rustsale-cli" \
    "$SRC/rustsale-fb-poller" \
    "$SRC/rustsale-campaign-scheduler" \
    "$SRC/rustsale-zalo-worker" \
    "$SRC/rustsale-license-worker" \
    "$SRC/rustsale-util-worker" \
    "$SRC/rustsale-scraper-worker" \
    "$SRC/rustsale-media-worker")"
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
Recommends: libsecret-tools, webp-pixbuf-loader
Suggests: libwebkitgtk-6.0-4
Installed-Size: $INSTALLED_KB
Maintainer: $MAINTAINER
Description: RSale (rustsale-v4), sales CRM for customer conversations and outreach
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
