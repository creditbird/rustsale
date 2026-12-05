#!/usr/bin/env bash
# Screenshot rig (nsh 0.8.1): all screens and dialogs, light/dark, 1280x800 and 960x600, demo data only.
#   cd app && shots/run.sh /path/to/out [sizes]      (wrap it in `heavy-job` + `timeout`: the first run builds the GPUI host)
#   sizes defaults to "1280x800 960x600"; SCHEMES (default "light dark") and PARTS (default "screens-a screens-b dialogs")
#   narrow the matrix, e.g. SCHEMES=light PARTS="screens-a screens-b" shots/run.sh /tmp/before 1280x800
# Needs a display (DISPLAY set) for the GPUI window; the window stays in the background.
# `nsh test <entry>` ends a step script after 30 s, so each scheme x size runs as three short parts.
# ShotsApp seeds a data folder under /tmp, and Demo refuses one outside the temp folder: TMPDIR must be /tmp.
# The GPUI test window opens phone-sized (390x844) and `setViewport` does not resize it on X11, so while a part runs
# a watcher resizes the new window with `xdotool windowsize`. Without xdotool the shots stay 390x844.
set -uo pipefail
cd "$(dirname "$0")/.."
out="${1:-/tmp/rustsale-shots}"
sizes="${2:-1280x800 960x600}"
mkdir -p "$out"
export TMPDIR=/tmp RUSTSALE_DEMO=1

watch_resize() { # $1 width, $2 height: resize any phone-sized window until killed
  command -v xdotool >/dev/null 2>&1 || return 0
  while :; do
    for id in $(xdotool search --onlyvisible --name '.' 2>/dev/null); do
      eval "$(xdotool getwindowgeometry --shell "$id" 2>/dev/null)"
      if [ "${WIDTH:-0}" = 390 ] && [ "${HEIGHT:-0}" = 844 ]; then
        xdotool windowsize "$id" "$1" "$2" 2>/dev/null && echo "resized window $id to $1x$2" >>"$out/resize.log"
      fi
    done
    sleep 0.25
  done
}

fail=0
for scheme in ${SCHEMES:-light dark}; do
  for size in $sizes; do
    for part in ${PARTS:-screens-a screens-b dialogs}; do
      echo "== $scheme $size $part"
      watch_resize "${size%x*}" "${size#*x}" & watcher=$!
      sed -e "s#__OUT__#${out}#" -e "s#__SCHEME__#${scheme}#" -e "s#__W__#${size%x*}#" \
          -e "s#__H__#${size#*x}#" -e "s#__PART__#${part}#" shots/steps.js \
        | nsh test shots/ShotsApp.tsx --target gpui || fail=1
      kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null
    done
  done
done
# Report the pixel size of every shot (a mismatch with the size in its name means the resize did not take).
python3 -I - "$out" <<'PY'
import glob, os, re, struct, sys
bad = 0
for f in sorted(glob.glob(os.path.join(sys.argv[1], "*.png"))):
    w, h = struct.unpack(">II", open(f, "rb").read(24)[16:24])
    m = re.search(r"-(\d+)\.png$", f)
    ok = m and int(m.group(1)) == w
    bad += 0 if ok else 1
    print(("ok   " if ok else "SIZE "), os.path.basename(f), f"{w}x{h}")
print(f"size mismatches: {bad}")
PY
exit $fail
