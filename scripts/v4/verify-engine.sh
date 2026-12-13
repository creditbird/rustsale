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
kind="$(python3 -I - <<'PY'
import hashlib, json, sys
m = json.load(open("manifest.json"))
assert m["schema"] == 1 and m["name"] == "rustsale-engine", "bad manifest header"
assert m["kind"] in ("stub", "real"), "bad kind"
for p, e in m["platforms"].items():
    d = open(e["file"], "rb").read()
    assert hashlib.sha256(d).hexdigest() == e["sha256"], f"{p}: sha256 mismatch"
    assert len(d) == e["size"], f"{p}: size mismatch"
print(f"manifest ok ({m['kind']}): {', '.join(sorted(m['platforms']))}", file=sys.stderr)
print(m["kind"])
PY
)"
[ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || { echo "no smoke for this host; hash check only" >&2; exit 0; }
bin="$dir/linux-x86_64/rustsale-engine"
[ -x "$bin" ] || { echo "no linux-x86_64 binary in $dir; hash check only" >&2; exit 0; }
data="$(mktemp -d)"
trap 'rm -rf "$data"' EXIT
reply="$(printf '{"id":"sup-1","op":"ping"}\n{"id":2,"op":"nope"}\n' | (cd "$data" && timeout 10 "$bin" --data-dir "$data"))" || { echo "engine exited non-zero on EOF" >&2; exit 1; }
case "$reply" in *'"id":"sup-1","ok":"pong"'*) ;; *) echo "bad ping reply: $reply" >&2; exit 1 ;; esac
# The stub answers with a flat {"id":2,"code":-104,...}; the real engine with {"id":2,"err":{"code":-104,...}}.
case "$reply" in *'"id":2,'*'"code":-104'*) ;; *) echo "bad unknown-op reply: $reply" >&2; exit 1 ;; esac
echo "smoke ok: $reply" >&2
if [ "$kind" = "stub" ]; then
  # B2: ping must be answered on the reader thread without waiting for a slow op.
  slow_out="$( (printf '{"id":2,"op":"slow"}\n{"id":"sup-1","op":"ping"}\n'; sleep 0.6) | (cd "$data" && timeout 5 "$bin" --data-dir "$data" --stub-slow 250) )" || { echo "stub slow-op smoke failed" >&2; exit 1; }
  first_line="$(printf '%s\n' "$slow_out" | head -n 1)"
  case "$first_line" in *'"id":"sup-1","ok":"pong"'*) ;; *) echo "ping was blocked behind slow op: $slow_out" >&2; exit 1 ;; esac
  case "$slow_out" in *'"id":2,"code":-104'*) ;; *) echo "missing slow op reply: $slow_out" >&2; exit 1 ;; esac
  # N3: EOF while a slow op is in flight must exit 0 promptly (no orphan).
  printf '{"id":2,"op":"slow"}\n' | (cd "$data" && timeout 2 "$bin" --data-dir "$data" --stub-slow 5000) >/dev/null || { echo "stub did not exit 0 promptly on EOF during slow op" >&2; exit 1; }
  # #214 N1: fatal exit code 75 hook works.
  set +e
  (cd "$data" && timeout 5 "$bin" --data-dir "$data" --stub-exit 75) >/dev/null 2>&1
  ec=$?
  set -e
  [ "$ec" -eq 75 ] || { echo "expected exit 75 from --stub-exit 75, got $ec" >&2; exit 1; }
  echo "stub hooks ok (concurrent ping, EOF during slow op, exit 75)" >&2
fi
