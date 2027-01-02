#!/usr/bin/env bash
# RS #502: run inside a CLEAN Fedora container (no build tools installed first, so dnf must resolve the package's own
# Requires): installs the .rpm, then checks that every ELF under /opt/rsale (subdirectories included) has no
# "not found" in ldd, and that the package declares the OpenSSL 3 sonames the binaries link.
# Usage: verify-rpm-install.sh <rsale-*.rpm>
set -euo pipefail

RPM_FILE="${1:?usage: verify-rpm-install.sh <rsale-*.rpm>}"

dnf -y install "$RPM_FILE"
rpm -q rsale
rpm -qR rsale | sort

# The declared sonames must be the ones the binaries link (libssl.so.3 / libcrypto.so.3), never OpenSSL 4.
reqs="$(rpm -qR rsale)"
grep -qxF 'libssl.so.3()(64bit)' <<<"$reqs"
grep -qxF 'libcrypto.so.3()(64bit)' <<<"$reqs"
if grep -E 'lib(ssl|crypto)\.so\.4' <<<"$reqs"; then echo "rsale still requires an OpenSSL 4 soname" >&2; exit 1; fi

n=0 miss=0
while IFS= read -r -d '' f; do
  [ "$(head -c4 "$f" | od -An -tx1 | tr -d ' \n')" = "7f454c46" ] || continue
  n=$((n + 1))
  out="$(ldd "$f" 2>&1 || true)"
  if grep -q 'not found' <<<"$out"; then
    echo "MISSING LIBS in $f:" >&2
    grep 'not found' <<<"$out" >&2
    miss=$((miss + 1))
  else
    echo "ok  $f"
  fi
done < <(find /opt/rsale -type f -print0)
echo "ELF files checked under /opt/rsale: $n, with missing libs: $miss"
# RS #598: the agent skill ships at both read-only paths
for f in /opt/rsale/skills/rsale/SKILL.md /usr/share/rsale/skills/rsale/SKILL.md; do
  test -f "$f" && test -s "$f" && test "$(stat -c %a "$f")" = 644
  ls -l "$f"
done
# RS #740: packaged Linux nsh/app.json must preserve ~/.local/share/rsale
if [ -f /opt/rsale/nsh/app.json ]; then
  grep -qF '"dataDir":"${homeDir}/.local/share/rsale"' /opt/rsale/nsh/app.json \
    || { echo "FAIL: /opt/rsale/nsh/app.json missing Linux dataDir" >&2; cat /opt/rsale/nsh/app.json >&2; exit 1; }
fi
[ "$n" -gt 0 ] || { echo "no ELF found under /opt/rsale" >&2; exit 1; }
[ "$miss" -eq 0 ]

# The workers really resolve OpenSSL 3 here (not just "no missing"): dnf must have pulled a libssl.so.3 provider.
ldd /opt/rsale/rsale-wa-worker | grep -E 'libssl\.so\.3 =>'
ldd /opt/rsale/rsale-wa-worker | grep -E 'libcrypto\.so\.3 =>'

# RS #742: verify in-process RLFX v1 worker shared library /opt/rsale/librsale_worker.so when bundled
# (must NOT be symlinked into /usr/bin, 0 missing libs, 0 GUI libs, links libsqlite3).
if [ -e /opt/rsale/librsale_worker.so ]; then
  test -f /opt/rsale/librsale_worker.so
  test ! -e /usr/bin/librsale_worker.so
  wl_ldd="$(ldd /opt/rsale/librsale_worker.so 2>&1)"
  if grep -q 'not found' <<<"$wl_ldd"; then
    echo "MISSING LIBS in /opt/rsale/librsale_worker.so:" >&2
    grep 'not found' <<<"$wl_ldd" >&2
    exit 1
  fi
  if grep -iE 'libgtk-4|libwebkit|libX11' <<<"$wl_ldd"; then
    echo "librsale_worker.so unexpectedly links GUI libs:" >&2
    printf '%s\n' "$wl_ldd" >&2
    exit 1
  fi
  grep -E 'libsqlite3\.so\.0 =>' <<<"$wl_ldd"
fi

# RS #743: verify in-process RLFX v1 media shared library /opt/rsale/librsale_media.so when bundled
# (must NOT be symlinked into /usr/bin, 0 missing libs, 0 forbidden GUI libs, 0 dynamic fork symbols).
if [ -e /opt/rsale/librsale_media.so ]; then
  test -f /opt/rsale/librsale_media.so
  test ! -e /usr/bin/librsale_media.so
  ml_ldd="$(ldd /opt/rsale/librsale_media.so 2>&1)"
  if grep -q 'not found' <<<"$ml_ldd"; then
    echo "MISSING LIBS in /opt/rsale/librsale_media.so:" >&2
    grep 'not found' <<<"$ml_ldd" >&2
    exit 1
  fi
  if grep -iE 'libgtk|libgdk-4|libgdk-3|libwebkit|libcairo|libpango|libx11|libxcb|libwayland|libqt|libgl\.|libglx|libvulkan|libpulse|libalsa|libasound|libdbus' <<<"$ml_ldd"; then
    echo "librsale_media.so unexpectedly links forbidden GUI libs:" >&2
    printf '%s\n' "$ml_ldd" >&2
    exit 1
  fi
  if (command -v nm >/dev/null 2>&1 && nm -D /opt/rsale/librsale_media.so 2>/dev/null | grep -Eq '\bfork(@|$)') \
     || (command -v readelf >/dev/null 2>&1 && readelf --dyn-syms -W /opt/rsale/librsale_media.so 2>/dev/null | grep -Eq '\bfork(@|$)'); then
    echo "librsale_media.so unexpectedly references dynamic symbol fork" >&2
    exit 1
  fi
fi

# RS #743: verify in-process RLFX v1 util shared library /opt/rsale/librsale_util.so when bundled
# (must NOT be symlinked into /usr/bin, 0 missing libs, 0 GUI/GLib/GDK/X11/Wayland/Qt/DBus libs, links libsqlite3, 0 dynamic fork symbols).
if [ -e /opt/rsale/librsale_util.so ]; then
  test -f /opt/rsale/librsale_util.so
  test ! -e /usr/bin/librsale_util.so
  ul_ldd="$(ldd /opt/rsale/librsale_util.so 2>&1)"
  if grep -q 'not found' <<<"$ul_ldd"; then
    echo "MISSING LIBS in /opt/rsale/librsale_util.so:" >&2
    grep 'not found' <<<"$ul_ldd" >&2
    exit 1
  fi
  if grep -iE 'libgtk|libgdk|libglib|libgobject|libgio|libwebkit|libcairo|libpango|libx11|libxcb|libwayland|libqt|libgl\.|libglx|libvulkan|libpulse|libalsa|libasound|libdbus' <<<"$ul_ldd"; then
    echo "librsale_util.so unexpectedly links forbidden GUI/GLib/DBus libs:" >&2
    printf '%s\n' "$ul_ldd" >&2
    exit 1
  fi
  grep -E 'libsqlite3\.so\.0 =>' <<<"$ul_ldd"
  if (command -v nm >/dev/null 2>&1 && nm -D /opt/rsale/librsale_util.so 2>/dev/null | grep -Eq '\bfork(@|$)') \
     || (command -v readelf >/dev/null 2>&1 && readelf --dyn-syms -W /opt/rsale/librsale_util.so 2>/dev/null | grep -Eq '\bfork(@|$)'); then
    echo "librsale_util.so unexpectedly references dynamic symbol fork" >&2
    exit 1
  fi
fi

# RS #744: verify in-process RLFX v1 campaigns, fb_poller & license shared libraries when bundled
# (must NOT be symlinked into /usr/bin, 0 missing libs, 0 GUI/GLib/GDK/X11/Wayland/Qt/Audio/DBus libs, 0 dynamic fork symbols).
for w3so in librsale_campaigns.so librsale_fb_poller.so librsale_license.so; do
  if [ -e "/opt/rsale/$w3so" ]; then
    test -f "/opt/rsale/$w3so"
    test ! -e "/usr/bin/$w3so"
    w3_ldd="$(ldd "/opt/rsale/$w3so" 2>&1)"
    if grep -q 'not found' <<<"$w3_ldd"; then
      echo "MISSING LIBS in /opt/rsale/$w3so:" >&2
      grep 'not found' <<<"$w3_ldd" >&2
      exit 1
    fi
    if grep -iE 'libgtk|libgdk|libglib|libgobject|libgio|libwebkit|libcairo|libpango|libx11|libxcb|libwayland|libqt|libgl\.|libglx|libvulkan|libpulse|libalsa|libasound|libdbus' <<<"$w3_ldd"; then
      echo "$w3so unexpectedly links forbidden GUI/GLib/DBus libs:" >&2
      printf '%s\n' "$w3_ldd" >&2
      exit 1
    fi
    if (command -v nm >/dev/null 2>&1 && nm -D "/opt/rsale/$w3so" 2>/dev/null | grep -Eq '\bfork(@|$)') \
       || (command -v readelf >/dev/null 2>&1 && readelf --dyn-syms -W "/opt/rsale/$w3so" 2>/dev/null | grep -Eq '\bfork(@|$)'); then
      echo "$w3so unexpectedly references dynamic symbol fork" >&2
      exit 1
    fi
  fi
done

# RS #565: verify pure-Rul rsale-kelvot-sync binary, permissions, symlink, shared libs (0 GUI), and CLI smoke.
test -x /opt/rsale/rsale-kelvot-sync
test "$(stat -c '%a' /opt/rsale/rsale-kelvot-sync)" = "755"
test "$(readlink /usr/bin/rsale-kelvot-sync)" = /opt/rsale/rsale-kelvot-sync
ks_ldd="$(ldd /opt/rsale/rsale-kelvot-sync 2>&1)"
if grep -q 'not found' <<<"$ks_ldd"; then
  echo "MISSING LIBS in /opt/rsale/rsale-kelvot-sync:" >&2
  grep 'not found' <<<"$ks_ldd" >&2
  exit 1
fi
if grep -iE 'libgtk-4|libwebkit|libX11' <<<"$ks_ldd"; then
  echo "rsale-kelvot-sync unexpectedly links GUI libs:" >&2
  printf '%s\n' "$ks_ldd" >&2
  exit 1
fi
grep -E 'libssl\.so\.3 =>' <<<"$ks_ldd"
grep -E 'libcrypto\.so\.3 =>' <<<"$ks_ldd"
grep -E 'libsqlite3\.so\.0 =>' <<<"$ks_ldd"
/opt/rsale/rsale-kelvot-sync --version
/usr/bin/rsale-kelvot-sync --help >/dev/null

# RS #571: verify pure-Rul rsale-email-worker binary, permissions, symlink, shared libs (0 GUI), and smoke contract when bundled.
if [ -e /opt/rsale/rsale-email-worker ]; then
  test -x /opt/rsale/rsale-email-worker
  test "$(stat -c '%a' /opt/rsale/rsale-email-worker)" = "755"
  test "$(readlink /usr/bin/rsale-email-worker)" = /opt/rsale/rsale-email-worker
  em_ldd="$(ldd /opt/rsale/rsale-email-worker 2>&1)"
  if grep -q 'not found' <<<"$em_ldd"; then
    echo "MISSING LIBS in /opt/rsale/rsale-email-worker:" >&2
    grep 'not found' <<<"$em_ldd" >&2
    exit 1
  fi
  if grep -iE 'libgtk-4|libwebkit|libX11' <<<"$em_ldd"; then
    echo "rsale-email-worker unexpectedly links GUI libs:" >&2
    printf '%s\n' "$em_ldd" >&2
    exit 1
  fi
  em_ver="$(/opt/rsale/rsale-email-worker --version)"
  echo "email-worker version: $em_ver"
  case "$em_ver" in "rsale-email-worker 0.1.0"*) ;; *) exit 1 ;; esac
  em_d="$(mktemp -d)"
  trap 'rm -rf "$em_d"' EXIT
  em_reply="$(printf '{"id":"em-1","op":"ping"}\n' | timeout 10 /opt/rsale/rsale-email-worker --data-dir "$em_d")"
  echo "email-worker ping: $em_reply"
  case "$em_reply" in *pong*) ;; *) exit 1 ;; esac
  coproc EM { /opt/rsale/rsale-email-worker --data-dir "$em_d"; }
  printf '{"id":"info-1","op":"engine.info"}\n' >&"${EM[1]}"
  IFS= read -r -t 10 em_info <&"${EM[0]}"
  echo "email-worker info: $em_info"
  case "$em_info" in *\"id\":\"info-1\"*\"name\":\"rsale-email-worker\"*) ;; *) exit 1 ;; esac
  rc_emlock=0; /opt/rsale/rsale-email-worker --data-dir "$em_d" </dev/null >/dev/null 2>&1 || rc_emlock=$?
  [ "$rc_emlock" = 75 ]
  em_in="${EM[1]}"; exec {em_in}>&-
  wait "$EM_PID"
  rc_emmiss=0; env -u RSALE_DATA_DIR -u RUSTSALE_DATA_DIR /opt/rsale/rsale-email-worker </dev/null >/dev/null 2>&1 || rc_emmiss=$?
  [ "$rc_emmiss" = 64 ]
  rc_emnodir=0; /opt/rsale/rsale-email-worker --data-dir "$em_d/does-not-exist" </dev/null >/dev/null 2>&1 || rc_emnodir=$?
  [ "$rc_emnodir" = 78 ]
fi

# RS #732: verify pure-Rul rsale-webhook-worker binary, permissions, symlink, shared libs (0 GUI), and smoke contract when bundled.
if [ -e /opt/rsale/rsale-webhook-worker ]; then
  test -x /opt/rsale/rsale-webhook-worker
  test "$(stat -c '%a' /opt/rsale/rsale-webhook-worker)" = "755"
  test "$(readlink /usr/bin/rsale-webhook-worker)" = /opt/rsale/rsale-webhook-worker
  wh_ldd="$(ldd /opt/rsale/rsale-webhook-worker 2>&1)"
  if grep -q 'not found' <<<"$wh_ldd"; then
    echo "MISSING LIBS in /opt/rsale/rsale-webhook-worker:" >&2
    grep 'not found' <<<"$wh_ldd" >&2
    exit 1
  fi
  if grep -iE 'libgtk-4|libwebkit|libX11' <<<"$wh_ldd"; then
    echo "rsale-webhook-worker unexpectedly links GUI libs:" >&2
    printf '%s\n' "$wh_ldd" >&2
    exit 1
  fi
  wh_ver="$(/opt/rsale/rsale-webhook-worker --version)"
  echo "webhook-worker version: $wh_ver"
  case "$wh_ver" in "rsale-webhook-worker 0.1.0"*) ;; *) exit 1 ;; esac
  wh_d="$(mktemp -d)"
  trap 'rm -rf "$wh_d"' EXIT
  wh_reply="$(printf '{"id":"wh-1","op":"ping"}\n' | timeout 10 /opt/rsale/rsale-webhook-worker --data-dir "$wh_d")"
  echo "webhook-worker ping: $wh_reply"
  case "$wh_reply" in *pong*) ;; *) exit 1 ;; esac
  coproc WH { /opt/rsale/rsale-webhook-worker --data-dir "$wh_d"; }
  printf '{"id":"info-1","op":"engine.info"}\n' >&"${WH[1]}"
  IFS= read -r -t 10 wh_info <&"${WH[0]}"
  echo "webhook-worker info: $wh_info"
  case "$wh_info" in *\"id\":\"info-1\"*\"name\":\"rsale-webhook-worker\"*) ;; *) exit 1 ;; esac
  rc_whlock=0; /opt/rsale/rsale-webhook-worker --data-dir "$wh_d" </dev/null >/dev/null 2>&1 || rc_whlock=$?
  [ "$rc_whlock" = 75 ]
  wh_in="${WH[1]}"; exec {wh_in}>&-
  wait "$WH_PID"
  rc_whmiss=0; env -u RSALE_DATA_DIR -u RUSTSALE_DATA_DIR /opt/rsale/rsale-webhook-worker </dev/null >/dev/null 2>&1 || rc_whmiss=$?
  [ "$rc_whmiss" = 2 ]
  rc_whnodir=0; /opt/rsale/rsale-webhook-worker --data-dir "$wh_d/does-not-exist" </dev/null >/dev/null 2>&1 || rc_whnodir=$?
  [ "$rc_whnodir" = 2 ]
fi
