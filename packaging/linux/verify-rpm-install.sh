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
[ "$n" -gt 0 ] || { echo "no ELF found under /opt/rsale" >&2; exit 1; }
[ "$miss" -eq 0 ]

# The workers really resolve OpenSSL 3 here (not just "no missing"): dnf must have pulled a libssl.so.3 provider.
ldd /opt/rsale/rsale-wa-worker | grep -E 'libssl\.so\.3 =>'
ldd /opt/rsale/rsale-wa-worker | grep -E 'libcrypto\.so\.3 =>'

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
