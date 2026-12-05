#!/usr/bin/env bash
# Screenshot rig (nsh 0.8.1, GPUI): all 15 screens, 3 dialogs and the N2 focus rings, Daylight/Midnight at
# 1280x800 and 960x600, demo data only.
#   cd app && heavy-job <bot> "<ticket>" -- timeout 2400 shots/run.sh /path/to/out
# Narrow it with SCHEMES ("light dark"), SIZES ("1280x800 960x600") and ONLY (comma list of screen ids, e.g. "dashboard,leads":
# only those screens, no dialogs or focus shots).
# How it works:
#   * Shots.test.tsx opens ShotsApp with `open(entry, { width, height, colorScheme })`, which is what sets the GPUI
#     window's viewport (`setViewport` and resizing the X11 window do not), then takes the shots with `app.screenshot`.
#   * With `xvfb-run` on PATH the whole run is re-executed on its own virtual display (`xvfb-run -a`, 1920x1080), so the GPUI
#     window never touches the desktop; without it the run uses the current DISPLAY.
#   * The demo data folder is seeded under TMPDIR (ShotsApp asks the host for it), and every `nsh test` is wrapped in `timeout`.
set -uo pipefail
cd "$(dirname "$0")/.."
if [ -z "${RS_SHOTS_XVFB:-}" ] && command -v xvfb-run >/dev/null 2>&1; then
  RS_SHOTS_XVFB=1 exec xvfb-run -a -s "-screen 0 1920x1080x24" "$0" "$@"
fi
out="$(mkdir -p "${1:-/tmp/rustsale-shots}" && cd "${1:-/tmp/rustsale-shots}" && pwd)"
sizes="${SIZES:-1280x800 960x600}"
schemes="${SCHEMES:-light dark}"
: "${DISPLAY:?run.sh needs a display: install xvfb-run or set DISPLAY}"
: "${TMPDIR:=/tmp}"
export TMPDIR RUSTSALE_DEMO=1 RS_SHOTS=1 RS_SHOTS_ONLY="${ONLY:-}"
ln -sfn "$out" shots/out # the test file writes to shots/out
trap 'rm -f shots/out' EXIT
unset WAYLAND_DISPLAY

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
