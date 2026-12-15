#!/usr/bin/env bash
# Tests the package gate for the cloak-runtime sidecar (issue #111): stage_tree must refuse a tree without a real
# sidecar next to the runner, and must install a real one at /opt/rustsale-v4/cloak-runtime.
# Usage: test-sidecar-gate.sh <compiled cloak-runtime>     (build it with packaging/linux/build-sidecar.sh)
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
set +e
REAL="${1:?usage: test-sidecar-gate.sh <compiled cloak-runtime>}"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail=0
ok() { echo "ok   - $1"; }
bad() { echo "FAIL - $1" >&2; fail=1; }

# stage_tree runs in its own shell, the way build-deb.sh runs it: under `set -e`, which `if` would switch off.
stage_in_shell() { bash -c 'source "$1/common.sh"; stage_tree "$2" "$3"' _ "$HERE" "$1" "$2"; }
mk_src() { # <dir>: an nsh output directory with a stand-in runner
  mkdir -p "$1"; cp /bin/true "$1/RustSale"; chmod 755 "$1/RustSale"
}
expect_refuse() { # <name> <src>
  if stage_in_shell "$2" "$T/root-$1" >/dev/null 2>&1; then bad "$1: stage_tree accepted it"; else ok "$1: refused"; fi
}

mk_src "$T/none";  expect_refuse "no sidecar" "$T/none"
mk_src "$T/stub";  : > "$T/stub/cloak-runtime"; chmod 755 "$T/stub/cloak-runtime"; expect_refuse "empty stub" "$T/stub"
mk_src "$T/text";  head -c 20000000 /dev/zero | tr '\0' 'x' > "$T/text/cloak-runtime"; chmod 755 "$T/text/cloak-runtime"; expect_refuse "not an ELF" "$T/text"
mk_src "$T/noexec"; cp "$REAL" "$T/noexec/cloak-runtime"; chmod 644 "$T/noexec/cloak-runtime"; expect_refuse "not executable" "$T/noexec"
mk_src "$T/leak"; cp "$REAL" "$T/leak/cloak-runtime"; chmod 755 "$T/leak/cloak-runtime"; printf 'playwright-core/package.json' >> "$T/leak/cloak-runtime"
expect_refuse "leaked build path" "$T/leak"

mk_src "$T/good"; cp "$REAL" "$T/good/cloak-runtime"; chmod 755 "$T/good/cloak-runtime"
if stage_in_shell "$T/good" "$T/root-good" >/dev/null 2>&1 && [[ -x "$T/root-good/opt/rustsale-v4/cloak-runtime" ]]; then
  ok "real sidecar staged at /opt/rustsale-v4/cloak-runtime"
else bad "real sidecar was not staged"; fi

# The staged binary answers on the sidecar protocol (no browser needed: health_check reports it is not launched yet).
reply="$(printf '{"id":"gate","command":"health_check","payload":{}}\n' | timeout 30 "$T/root-good/opt/rustsale-v4/cloak-runtime" 2>/dev/null | head -n1)"
if [[ "$reply" == *'"id":"gate"'* ]]; then ok "staged sidecar answers on stdin/stdout"; else bad "staged sidecar gave no protocol reply: $reply"; fi
exit $fail
