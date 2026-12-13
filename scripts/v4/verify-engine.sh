#!/usr/bin/env bash
# RS-V4 #182 (P2-8): checks a packaged engine directory (output of package-engine.sh).
#   scripts/v4/verify-engine.sh ENGINE_DIR
# 1. `sha256sum -c SHA256SUMS`, and every manifest.json entry matches its file.
# 2. Smoke on a matching host: spawn with `--data-dir`, send `ping` -> "pong", an unknown op -> code -104,
#    close stdin and expect exit 0 (EOF is the clean shutdown).
#    - stub: checks `--stub-slow` concurrency, prompt EOF exit, and `--stub-exit 75`.
#    - real: checks `ping` -> "pong", `engine.info` -> ok, `engine.lock` contention -> exit 75,
#            clean EOF lock release, and missing/relative/non-existent `--data-dir` -> exit 64/78.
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
if [ "$kind" = "real" ]; then
  ENGINE_BIN="$bin" ENGINE_DATA="$data" timeout 20 python3 -I - <<'PY'
import json
import os
import subprocess
import sys

bin_path = os.environ["ENGINE_BIN"]
data_dir = os.environ["ENGINE_DATA"]


def send_and_read(proc, payload):
    assert proc.stdin is not None and proc.stdout is not None
    proc.stdin.write(json.dumps(payload, separators=(",", ":")) + "\n")
    proc.stdin.flush()
    for _ in range(32):
        line = proc.stdout.readline()
        assert line, f"unexpected EOF waiting for reply to {payload!r}"
        msg = json.loads(line)
        if isinstance(msg, dict) and "event" in msg and "id" not in msg:
            continue
        return msg
    raise AssertionError(
        f"too many unsolicited event frames waiting for reply to {payload!r}"
    )


# Keep stdin open while checking fast-lane ops and lock contention (EOF exits immediately).
p1 = subprocess.Popen(
    [bin_path, "--data-dir", data_dir],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
)
try:
    pong = send_and_read(p1, {"id": "real-ping", "op": "ping"})
    assert pong == {"id": "real-ping", "ok": "pong"}, f"bad ping reply: {pong!r}"

    info = send_and_read(p1, {"id": "real-info", "op": "engine.info"})
    assert info.get("id") == "real-info", f"bad engine.info id: {info!r}"
    ok = info.get("ok")
    assert isinstance(ok, dict), f"bad engine.info ok payload: {info!r}"
    assert ok.get("name") == "rustsale-engine", f"bad engine.info name: {ok!r}"
    assert ok.get("protocol") == 1, f"bad engine.info protocol: {ok!r}"
    assert isinstance(ok.get("version"), str) and ok["version"], f"bad engine.info version: {ok!r}"

    # Second engine on the same --data-dir must exit 75 (LOCK_BUSY) while engine #1 holds engine.lock.
    p2 = subprocess.run(
        [bin_path, "--data-dir", data_dir],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=5,
    )
    assert p2.returncode == 75, f"expected lock contention exit 75, got {p2.returncode} (stderr={p2.stderr!r})"

    assert p1.stdin is not None
    p1.stdin.close()
    rc1 = p1.wait(timeout=5)
    assert rc1 == 0, f"expected clean EOF exit 0, got {rc1}"
finally:
    if p1.poll() is None:
        p1.kill()
        p1.wait(timeout=5)

# Lock must be released after engine #1 exited cleanly on EOF.
p3 = subprocess.run(
    [bin_path, "--data-dir", data_dir],
    input='{"id":"after-eof","op":"ping"}\n',
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
    timeout=5,
)
assert p3.returncode == 0, f"expected post-EOF re-acquire exit 0, got {p3.returncode} (stderr={p3.stderr!r})"
assert '"id":"after-eof","ok":"pong"' in p3.stdout, f"bad post-EOF ping reply: {p3.stdout!r}"

# CLI / data-dir validation exit codes: 64 (missing or relative --data-dir), 78 (non-existent dir).
clean_env = {k: v for k, v in os.environ.items() if k != "RUSTSALE_DATA_DIR"}

p_missing = subprocess.run(
    [bin_path],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
    env=clean_env,
    timeout=5,
)
assert p_missing.returncode == 64, f"expected exit 64 for missing --data-dir, got {p_missing.returncode}"

p_rel = subprocess.run(
    [bin_path, "--data-dir", "relative/dir"],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
    env=clean_env,
    timeout=5,
)
assert p_rel.returncode == 64, f"expected exit 64 for relative --data-dir, got {p_rel.returncode}"

p_nodir = subprocess.run(
    [bin_path, "--data-dir", os.path.join(data_dir, "does-not-exist")],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
    env=clean_env,
    timeout=5,
)
assert p_nodir.returncode == 78, f"expected exit 78 for non-existent --data-dir, got {p_nodir.returncode}"

print(
    "real engine ok (ping, engine.info, lock contention exit 75, EOF lock release, --data-dir exit 64/78)",
    file=sys.stderr,
)
PY
fi
