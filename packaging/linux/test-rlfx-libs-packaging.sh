#!/usr/bin/env bash
# RS #743/#744: tests assert_{media,util,campaigns,fb_poller,license}_lib(), assert_rlfx_no_fork(),
# stage_tree(), and stage_p3_rul_binaries() in packaging/linux/common.sh on throwaway files under /tmp.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=packaging/linux/common.sh
source "$HERE/common.sh"

T="$(mktemp -d /tmp/rs-744-rlfx-libs-test-XXXXXX)"
trap 'rm -rf "$T"' EXIT
fail=0
ok() { echo "PASS: $*"; }
bad() { echo "FAIL: $*" >&2; fail=1; }

ALL_ASSERTS=(
  assert_media_lib
  assert_util_lib
  assert_campaigns_lib
  assert_fb_poller_lib
  assert_license_lib
)
STRICT_ASSERTS=(
  assert_util_lib
  assert_campaigns_lib
  assert_fb_poller_lib
  assert_license_lib
)
ALL_LIBS=(
  librsale_media.so
  librsale_util.so
  librsale_campaigns.so
  librsale_fb_poller.so
  librsale_license.so
)
ALL_STANDALONE_BINS=(
  rsale-media-worker
  rsale-util-worker
  rsale-campaign-scheduler
  rsale-fb-poller
  rsale-license-worker
)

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

# 1. Valid shared library passes all 5 assert_*_lib functions.
for fn in "${ALL_ASSERTS[@]}"; do
  "$fn" "$GOOD_SO" && ok "1 $fn accepts valid ET_DYN .so" || bad "1 $fn failed on $GOOD_SO"
done

# 2. Non-ELF and missing files are rejected by all 5 assert_*_lib functions.
printf 'not an elf\n' > "$T/not_elf.so"
for fn in "${ALL_ASSERTS[@]}"; do
  if "$fn" "$T/not_elf.so" 2>/dev/null; then bad "2a $fn accepted non-ELF"; else ok "2a $fn rejects non-ELF"; fi
  if "$fn" "$T/missing.so" 2>/dev/null; then bad "2b $fn accepted missing file"; else ok "2b $fn rejects missing file"; fi
done

# 3. Dynamic fork symbol is rejected by all 5 assert_*_lib functions.
if [[ -n "$FORK_SO" ]]; then
  for fn in "${ALL_ASSERTS[@]}"; do
    if "$fn" "$FORK_SO" 2>/dev/null; then bad "3 $fn accepted fork symbol"; else ok "3 $fn rejects fork symbol"; fi
  done
fi

# 4. ldd policy checks via mocked ldd in a subshell PATH:
#    - media allows libgdk_pixbuf-2.0 / libglib-2.0 / libgobject-2.0 / libgio-2.0
#    - media forbids libgtk-4, libgdk-4, libX11, libdbus, etc.
#    - util, campaigns, fb_poller, license forbid libglib-2.0 / libgdk_pixbuf-2.0 as well as GUI/DBus/Audio libs.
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
for fn in "${STRICT_ASSERTS[@]}"; do
  if PATH="$T/mock-glib:$PATH" "$fn" "$GOOD_SO" 2>/dev/null; then
    bad "4b $fn accepted glib/gdk-pixbuf"
  else
    ok "4b $fn rejects glib/gdk-pixbuf"
  fi
done
for fn in "${ALL_ASSERTS[@]}"; do
  if PATH="$T/mock-gtk:$PATH" "$fn" "$GOOD_SO" 2>/dev/null; then
    bad "4c $fn accepted libgtk-4"
  else
    ok "4c $fn rejects libgtk-4"
  fi
  if PATH="$T/mock-missing:$PATH" "$fn" "$GOOD_SO" 2>/dev/null; then
    bad "4d $fn accepted missing lib"
  else
    ok "4d $fn rejects missing lib"
  fi
done

# 5. stage_tree() stages all 5 RLFX .so libs into /opt/rsale/ (0755, NO /usr/bin symlink)
#    while keeping standalone CLI/worker binaries symlinked into /usr/bin/.
mkdir -p "$T/src" "$T/root"
printf 'stand-in\n' > "$T/src/RSale"
printf '\177ELF' > "$T/src/cloak-runtime"
truncate -s 11000000 "$T/src/cloak-runtime"
chmod 0755 "$T/src/RSale" "$T/src/cloak-runtime"
for wbin in "${ALL_STANDALONE_BINS[@]}"; do
  printf '#!/bin/sh\necho ok\n' > "$T/src/$wbin"
  chmod 0755 "$T/src/$wbin"
done
for lib in "${ALL_LIBS[@]}"; do
  cp "$GOOD_SO" "$T/src/$lib"
  chmod 0644 "$T/src/$lib"
done

stage_tree "$T/src" "$T/root"
for lib in "${ALL_LIBS[@]}"; do
  [[ -f "$T/root/opt/rsale/$lib" ]] && ok "5 $lib staged in /opt/rsale/" || bad "5 $lib missing in /opt/rsale/"
  [[ "$(stat -c %a "$T/root/opt/rsale/$lib")" == "755" ]] && ok "5 $lib mode is 0755" || bad "5 $lib mode != 755"
  [[ ! -e "$T/root/usr/bin/$lib" && ! -L "$T/root/usr/bin/$lib" ]] && ok "5 $lib not in /usr/bin" || bad "5 $lib unexpectedly in /usr/bin"
done
for wbin in "${ALL_STANDALONE_BINS[@]}"; do
  [[ -x "$T/root/opt/rsale/$wbin" ]] && ok "5 standalone $wbin kept in /opt/rsale/" || bad "5 $wbin missing"
  [[ "$(readlink "$T/root/usr/bin/$wbin")" == "/opt/rsale/$wbin" ]] && ok "5 standalone $wbin symlinked in /usr/bin/" || bad "5 $wbin symlink missing"
done

# 6. stage_p3_rul_binaries() supports RSALE_*_LIB and silent fallback RUSTSALE_*_LIB for all 5 libs.
mkdir -p "$T/fake-repo/scripts/v4" "$T/p3-primary" "$T/p3-fallback"
(
  REPO="$T/fake-repo"
  RSALE_MEDIA_LIB="$GOOD_SO" RSALE_UTIL_LIB="$GOOD_SO" \
    RSALE_CAMPAIGNS_LIB="$GOOD_SO" RSALE_FB_POLLER_LIB="$GOOD_SO" RSALE_LICENSE_LIB="$GOOD_SO" \
    RUSTSALE_MEDIA_LIB="" RUSTSALE_UTIL_LIB="" \
    RUSTSALE_CAMPAIGNS_LIB="" RUSTSALE_FB_POLLER_LIB="" RUSTSALE_LICENSE_LIB="" \
    stage_p3_rul_binaries "$T/p3-primary"
)
all_primary_ok=1
for lib in "${ALL_LIBS[@]}"; do
  [[ -f "$T/p3-primary/$lib" ]] || { bad "6a stage_p3_rul_binaries missing $lib with RSALE_*_LIB"; all_primary_ok=0; }
done
[[ "$all_primary_ok" == "1" ]] && ok "6a stage_p3_rul_binaries stages all 5 libs via RSALE_*_LIB"

(
  REPO="$T/fake-repo"
  RSALE_MEDIA_LIB="" RSALE_UTIL_LIB="" \
    RSALE_CAMPAIGNS_LIB="" RSALE_FB_POLLER_LIB="" RSALE_LICENSE_LIB="" \
    RUSTSALE_MEDIA_LIB="$GOOD_SO" RUSTSALE_UTIL_LIB="$GOOD_SO" \
    RUSTSALE_CAMPAIGNS_LIB="$GOOD_SO" RUSTSALE_FB_POLLER_LIB="$GOOD_SO" RUSTSALE_LICENSE_LIB="$GOOD_SO" \
    stage_p3_rul_binaries "$T/p3-fallback"
)
all_fallback_ok=1
for lib in "${ALL_LIBS[@]}"; do
  [[ -f "$T/p3-fallback/$lib" ]] || { bad "6b stage_p3_rul_binaries missing $lib with RUSTSALE_*_LIB"; all_fallback_ok=0; }
done
[[ "$all_fallback_ok" == "1" ]] && ok "6b stage_p3_rul_binaries stages all 5 libs via silent fallback RUSTSALE_*_LIB"

exit "$fail"
