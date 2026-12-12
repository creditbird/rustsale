#!/usr/bin/env bash
# RS-V4 #182 (P2-8): checks a packaged engine directory (output of package-engine.sh).
#   scripts/v4/verify-engine.sh ENGINE_DIR
# 1. `sha256sum -c SHA256SUMS`, and every manifest.json entry matches its file.
# 2. Smoke on a matching host: spawn with `--data-dir`, send `ping` -> "pong", an unknown op -> code -104,
#    close stdin and expect exit 0 (EOF is the clean shutdown).
set -euo pipefail
dir="${1:?usage: verify-engine.sh ENGINE_DIR}"
dir="$(cd "$dir" && pwd)"
cd "$dir"
sha256sum -c SHA256SUMS >&2
python3 -I - <<'PY'
import hashlib, json, sys
m = json.load(open("manifest.json"))
assert m["schema"] == 1 and m["name"] == "rustsale-engine", "bad manifest header"
assert m["kind"] in ("stub", "real"), "bad kind"
for p, e in m["platforms"].items():
    d = open(e["file"], "rb").read()
    assert hashlib.sha256(d).hexdigest() == e["sha256"], f"{p}: sha256 mismatch"
    assert len(d) == e["size"], f"{p}: size mismatch"
print(f"manifest ok ({m['kind']}): {', '.join(sorted(m['platforms']))}", file=sys.stderr)
PY
[ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || { echo "no smoke for this host; hash check only" >&2; exit 0; }
bin="$dir/linux-x86_64/rustsale-engine"
[ -x "$bin" ] || { echo "no linux-x86_64 binary in $dir; hash check only" >&2; exit 0; }
data="$(mktemp -d)"
trap 'rm -rf "$data"' EXIT
reply="$(printf '{"id":"sup-1","op":"ping"}\n{"id":2,"op":"nope"}\n' | (cd "$data" && timeout 10 "$bin" --data-dir "$data"))" || { echo "engine exited non-zero on EOF" >&2; exit 1; }
case "$reply" in *'"id":"sup-1","ok":"pong"'*) ;; *) echo "bad ping reply: $reply" >&2; exit 1 ;; esac
case "$reply" in *'"id":2,"code":-104'*) ;; *) echo "bad unknown-op reply: $reply" >&2; exit 1 ;; esac
echo "smoke ok: $reply" >&2
