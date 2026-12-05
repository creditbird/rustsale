#!/usr/bin/env bash
# Screenshot rig (nsh 0.8.1, GPUI): all 15 screens, 3 dialogs and the N2 focus rings, Daylight/Midnight at
# 1280x800 and 960x600, demo data only.
#   cd app && heavy-job <bot> "<ticket>" -- timeout 2400 shots/run.sh /path/to/out
# Narrow it with SCHEMES ("light dark"), SIZES ("1280x800 960x600") and ONLY (comma list of screen ids, e.g. "dashboard,leads":
# only those screens, no dialogs or focus shots).
# How it works:
#   * Shots.test.tsx opens ShotsApp with `open(entry, { width, height, colorScheme })`, which is what sets the GPUI
#     window's viewport (`setViewport` and resizing the X11 window do not), then takes the shots with `app.screenshot`.
#   * The GPUI host runs on its own Xvfb display, never the real DISPLAY (WAYLAND_DISPLAY is dropped so it cannot use
#     the desktop's compositor), and the Xvfb is stopped by its own PID at the end. Set XVFB to its path if it is not on PATH.
#   * The demo data folder is seeded under TMPDIR (ShotsApp asks the host for it), and every `nsh test` is wrapped in `timeout`.
set -uo pipefail
cd "$(dirname "$0")/.."
out="$(mkdir -p "${1:-/tmp/rustsale-shots}" && cd "${1:-/tmp/rustsale-shots}" && pwd)"
sizes="${SIZES:-1280x800 960x600}"
schemes="${SCHEMES:-light dark}"
xvfb="${XVFB:-$(command -v Xvfb || true)}"
[ -x "$xvfb" ] || { echo "run.sh: Xvfb not found (set XVFB=/path/to/Xvfb)" >&2; exit 2; }
: "${TMPDIR:=/tmp}"
export TMPDIR RUSTSALE_DEMO=1 RS_SHOTS=1 RS_SHOTS_ONLY="${ONLY:-}"
ln -sfn "$out" shots/out # the test file writes to shots/out
unset WAYLAND_DISPLAY

# A private X display for the GPUI host (first free number from :90).
n=90
while [ -e "/tmp/.X11-unix/X$n" ] || [ -e "/tmp/.X$n-lock" ]; do n=$((n + 1)); done
"$xvfb" ":$n" -screen 0 1600x1000x24 -nolisten tcp >"$out/xvfb.log" 2>&1 &
xvfb_pid=$!
trap 'kill "$xvfb_pid" 2>/dev/null; wait "$xvfb_pid" 2>/dev/null; rm -f shots/out' EXIT
for _ in $(seq 1 50); do [ -e "/tmp/.X11-unix/X$n" ] && break; sleep 0.1; done
[ -e "/tmp/.X11-unix/X$n" ] || { echo "run.sh: Xvfb :$n did not start (see $out/xvfb.log)" >&2; exit 2; }
export DISPLAY=":$n"

fail=0
for scheme in $schemes; do
  for size in $sizes; do
    echo "== $scheme $size"
    timeout 2400 nsh test shots/Shots.test.tsx --target gpui --filter "shots $scheme $size" || fail=1
  done
done

# Report the pixel size of every shot against the size in its name (a mismatch means the viewport did not take).
python3 -I - "$out" <<'PY'
import glob, os, re, struct, sys
bad = 0
for f in sorted(glob.glob(os.path.join(sys.argv[1], "*.png"))):
    if os.path.basename(f).startswith("."):
        continue
    w, h = struct.unpack(">II", open(f, "rb").read(24)[16:24])
    m = re.search(r"-(\d+)x(\d+)\.png$", f)
    ok = bool(m) and (int(m.group(1)), int(m.group(2))) == (w, h)
    bad += 0 if ok else 1
    print(("ok   " if ok else "SIZE "), os.path.basename(f), f"{w}x{h}")
print(f"size mismatches: {bad}")
PY
exit $fail
