#!/usr/bin/env bash
# RS #743: tests assert_media_lib(), assert_util_lib(), assert_rlfx_no_fork(), stage_tree(),
# and stage_p3_rul_binaries() in packaging/linux/common.sh on throwaway files under /tmp.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=packaging/linux/common.sh
source "$HERE/common.sh"

T="$(mktemp -d /tmp/rs-743-rlfx-libs-test-XXXXXX)"
trap 'rm -rf "$T"' EXIT
fail=0
ok() { echo "PASS: $*"; }
bad() { echo "FAIL: $*" >&2; fail=1; }

# Pick a real ET_DYN shared library on this host (or compile minimal test .so if gcc/cc exists).
GOOD_SO=""
FORK_SO=""
if command -v cc >/dev/null 2>&1; then
  cat > "$T/good.c" <<'CEOF'
int rsale_test_noop(void) { return 42; }
CEOF
  cc -shared -fPIC -o "$T/libgood.so" "$T/good.c"
  GOOD_SO="$T/libgood.so"

  cat > "$T/with_fork.c" <<'CEOF'
#include <unistd.h>
pid_t rsale_test_fork(void) { return fork(); }
CEOF
  cc -shared -fPIC -o "$T/libwith_fork.so" "$T/with_fork.c"
  FORK_SO="$T/libwith_fork.so"
else
  for cand in /usr/lib/libz.so.1 /lib/x86_64-linux-gnu/libz.so.1 /usr/lib64/libz.so.1; do
    if [[ -f "$cand" ]]; then GOOD_SO="$cand"; break; fi
  done
fi

[[ -n "$GOOD_SO" && -f "$GOOD_SO" ]] || { echo "FAIL: no test shared object available" >&2; exit 1; }

# 1. Valid shared library passes both assert_media_lib and assert_util_lib.
assert_media_lib "$GOOD_SO" && ok "1a assert_media_lib accepts valid ET_DYN .so" || bad "1a assert_media_lib failed on $GOOD_SO"
assert_util_lib "$GOOD_SO" && ok "1b assert_util_lib accepts valid ET_DYN .so" || bad "1b assert_util_lib failed on $GOOD_SO"

# 2. Non-ELF and missing files are rejected.
printf 'not an elf\n' > "$T/not_elf.so"
if assert_media_lib "$T/not_elf.so" 2>/dev/null; then bad "2a assert_media_lib accepted non-ELF"; else ok "2a assert_media_lib rejects non-ELF"; fi
if assert_util_lib "$T/not_elf.so" 2>/dev/null; then bad "2b assert_util_lib accepted non-ELF"; else ok "2b assert_util_lib rejects non-ELF"; fi
if assert_media_lib "$T/missing.so" 2>/dev/null; then bad "2c assert_media_lib accepted missing file"; else ok "2c assert_media_lib rejects missing file"; fi
if assert_util_lib "$T/missing.so" 2>/dev/null; then bad "2d assert_util_lib accepted missing file"; else ok "2d assert_util_lib rejects missing file"; fi

# 3. Dynamic fork symbol is rejected by both assert_media_lib and assert_util_lib.
if [[ -n "$FORK_SO" ]]; then
  if assert_media_lib "$FORK_SO" 2>/dev/null; then bad "3a assert_media_lib accepted fork symbol"; else ok "3a assert_media_lib rejects fork symbol"; fi
  if assert_util_lib "$FORK_SO" 2>/dev/null; then bad "3b assert_util_lib accepted fork symbol"; else ok "3b assert_util_lib rejects fork symbol"; fi
fi

# 4. ldd policy checks via mocked ldd in a subshell PATH:
#    - media allows libgdk_pixbuf-2.0 / libglib-2.0 / libgobject-2.0 / libgio-2.0
#    - media forbids libgtk-4, libgdk-4, libX11, libdbus, etc.
#    - util forbids libglib-2.0 / libgdk_pixbuf-2.0 as well as GUI/DBus libs.
mkdir -p "$T/mock-glib" "$T/mock-gtk" "$T/mock-missing"
cat > "$T/mock-glib/ldd" <<'EOF'
#!/usr/bin/env bash
cat <<'OUT'
	linux-vdso.so.1 (0x00007fff00000000)
	libgdk_pixbuf-2.0.so.0 => /usr/lib/libgdk_pixbuf-2.0.so.0 (0x00007f0000001000)
	libglib-2.0.so.0 => /usr/lib/libglib-2.0.so.0 (0x00007f0000002000)
	libgobject-2.0.so.0 => /usr/lib/libgobject-2.0.so.0 (0x00007f0000003000)
	libgio-2.0.so.0 => /usr/lib/libgio-2.0.so.0 (0x00007f0000004000)
	libc.so.6 => /usr/lib/libc.so.6 (0x00007f0000005000)
OUT
EOF
cat > "$T/mock-gtk/ldd" <<'EOF'
#!/usr/bin/env bash
cat <<'OUT'
	libgtk-4.so.1 => /usr/lib/libgtk-4.so.1 (0x00007f0000001000)
	libc.so.6 => /usr/lib/libc.so.6 (0x00007f0000005000)
OUT
EOF
cat > "$T/mock-missing/ldd" <<'EOF'
#!/usr/bin/env bash
cat <<'OUT'
	libfoo.so.0 => not found
	libc.so.6 => /usr/lib/libc.so.6 (0x00007f0000005000)
OUT
EOF
chmod 0755 "$T/mock-glib/ldd" "$T/mock-gtk/ldd" "$T/mock-missing/ldd"

if PATH="$T/mock-glib:$PATH" assert_media_lib "$GOOD_SO"; then
  ok "4a assert_media_lib allows gdk-pixbuf/glib/gobject/gio"
else
  bad "4a assert_media_lib rejected allowed gdk-pixbuf/glib"
fi
if PATH="$T/mock-glib:$PATH" assert_util_lib "$GOOD_SO" 2>/dev/null; then
  bad "4b assert_util_lib accepted glib/gdk-pixbuf"
else
  ok "4b assert_util_lib rejects glib/gdk-pixbuf"
fi
if PATH="$T/mock-gtk:$PATH" assert_media_lib "$GOOD_SO" 2>/dev/null; then
  bad "4c assert_media_lib accepted libgtk-4"
else
  ok "4c assert_media_lib rejects libgtk-4"
fi
if PATH="$T/mock-missing:$PATH" assert_media_lib "$GOOD_SO" 2>/dev/null; then
  bad "4d assert_media_lib accepted missing lib"
else
  ok "4d assert_media_lib rejects missing lib"
fi
if PATH="$T/mock-missing:$PATH" assert_util_lib "$GOOD_SO" 2>/dev/null; then
  bad "4e assert_util_lib accepted missing lib"
else
  ok "4e assert_util_lib rejects missing lib"
fi

# 5. stage_tree() stages librsale_media.so and librsale_util.so into /opt/rsale/ (0755, NO /usr/bin symlink)
#    while keeping standalone rsale-media-worker and rsale-util-worker symlinked into /usr/bin/.
mkdir -p "$T/src" "$T/root"
printf 'stand-in\n' > "$T/src/RSale"
printf '\177ELF' > "$T/src/cloak-runtime"
truncate -s 11000000 "$T/src/cloak-runtime"
printf '#!/bin/sh\necho ok\n' > "$T/src/rsale-media-worker"
printf '#!/bin/sh\necho ok\n' > "$T/src/rsale-util-worker"
cp "$GOOD_SO" "$T/src/librsale_media.so"
cp "$GOOD_SO" "$T/src/librsale_util.so"
chmod 0755 "$T/src/RSale" "$T/src/cloak-runtime" "$T/src/rsale-media-worker" "$T/src/rsale-util-worker"
chmod 0644 "$T/src/librsale_media.so" "$T/src/librsale_util.so"

stage_tree "$T/src" "$T/root"
for lib in librsale_media.so librsale_util.so; do
  [[ -f "$T/root/opt/rsale/$lib" ]] && ok "5 $lib staged in /opt/rsale/" || bad "5 $lib missing in /opt/rsale/"
  [[ "$(stat -c %a "$T/root/opt/rsale/$lib")" == "755" ]] && ok "5 $lib mode is 0755" || bad "5 $lib mode != 755"
  [[ ! -e "$T/root/usr/bin/$lib" && ! -L "$T/root/usr/bin/$lib" ]] && ok "5 $lib not in /usr/bin" || bad "5 $lib unexpectedly in /usr/bin"
done
for wbin in rsale-media-worker rsale-util-worker; do
  [[ -x "$T/root/opt/rsale/$wbin" ]] && ok "5 standalone $wbin kept in /opt/rsale/" || bad "5 $wbin missing"
  [[ "$(readlink "$T/root/usr/bin/$wbin")" == "/opt/rsale/$wbin" ]] && ok "5 standalone $wbin symlinked in /usr/bin/" || bad "5 $wbin symlink missing"
done

# 6. stage_p3_rul_binaries() supports RSALE_{MEDIA,UTIL}_LIB and silent fallback RUSTSALE_{MEDIA,UTIL}_LIB.
mkdir -p "$T/fake-repo/scripts/v4" "$T/p3-primary" "$T/p3-fallback"
(
  REPO="$T/fake-repo"
  RSALE_MEDIA_LIB="$GOOD_SO" RSALE_UTIL_LIB="$GOOD_SO" \
    RUSTSALE_MEDIA_LIB="" RUSTSALE_UTIL_LIB="" \
    stage_p3_rul_binaries "$T/p3-primary"
)
[[ -f "$T/p3-primary/librsale_media.so" && -f "$T/p3-primary/librsale_util.so" ]] \
  && ok "6a stage_p3_rul_binaries stages via RSALE_{MEDIA,UTIL}_LIB" \
  || bad "6a stage_p3_rul_binaries failed with RSALE_{MEDIA,UTIL}_LIB"

(
  REPO="$T/fake-repo"
  RSALE_MEDIA_LIB="" RSALE_UTIL_LIB="" \
    RUSTSALE_MEDIA_LIB="$GOOD_SO" RUSTSALE_UTIL_LIB="$GOOD_SO" \
    stage_p3_rul_binaries "$T/p3-fallback"
)
[[ -f "$T/p3-fallback/librsale_media.so" && -f "$T/p3-fallback/librsale_util.so" ]] \
  && ok "6b stage_p3_rul_binaries stages via silent fallback RUSTSALE_{MEDIA,UTIL}_LIB" \
  || bad "6b stage_p3_rul_binaries failed with RUSTSALE_{MEDIA,UTIL}_LIB"

exit "$fail"
