#!/usr/bin/env bash
# RS-V4 #188 (P2-4): checks a packaged worker directory (output of package-rul-worker.sh).
#   scripts/v4/verify-rul-worker.sh WORKER_DIR
# 1. `sha256sum -c SHA256SUMS`, and every manifest.json entry matches its file.
# 2. Smoke: if a binary for this host exists, spawn it, send `ping`, expect "pong", close stdin and
#    expect exit code 0 (WORKER_PROTOCOL.md "Lifecycle"). Binaries for other platforms are checked by hash only.
set -euo pipefail
dir="${1:?usage: verify-rul-worker.sh WORKER_DIR}"
cd "$dir"
sha256sum -c SHA256SUMS >&2
python3 -I - <<'PY'
import hashlib, json, os, sys
m = json.load(open("manifest.json"))
assert m["schema"] == 1 and m["name"] == "rustsale-rul-worker", "bad manifest header"
for p, e in m["platforms"].items():
    d = open(e["file"], "rb").read()
    assert hashlib.sha256(d).hexdigest() == e["sha256"], f"{p}: sha256 mismatch"
    assert len(d) == e["size"], f"{p}: size mismatch"
print(f"manifest ok: {', '.join(sorted(m['platforms']))}", file=sys.stderr)
PY
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) host=linux-x86_64 ;;
  Linux-aarch64) host=linux-aarch64 ;;
  Darwin-arm64) host=macos-aarch64 ;;
  *) echo "no smoke for this host; hash check only" >&2; exit 0 ;;
esac
bin="$host/rustsale-rul-worker"
[ -x "$bin" ] || { echo "no $host binary in $dir; hash check only" >&2; exit 0; }

reply="$(printf '{"id":1,"op":"ping"}\n' | (cd "$(mktemp -d)" && timeout 10 "$OLDPWD/$bin" 2>/dev/null))" || { echo "worker exited non-zero on EOF" >&2; exit 1; }
case "$reply" in *pong*) echo "smoke ok ($host): $reply" >&2 ;; *) echo "bad ping reply: $reply" >&2; exit 1 ;; esac
