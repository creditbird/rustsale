#!/usr/bin/env bash
# Screenshot rig (nsh 0.8.1): all screens and dialogs, light/dark, 1280x800 and 960x600, demo data only.
#   cd app && shots/run.sh /path/to/out      (wrap it in `heavy-job`: the first run builds the GPUI host)
# Needs a display (DISPLAY set) for the GPUI window; the window stays in the background.
# `nsh test <entry>` ends a step script after 30 s, so each scheme x size runs as three short parts.
# ShotsApp seeds a data folder under /tmp, and Demo refuses one outside the temp folder: TMPDIR must be /tmp.
set -uo pipefail
cd "$(dirname "$0")/.."
out="${1:-/tmp/rustsale-shots}"
mkdir -p "$out"
export TMPDIR=/tmp RUSTSALE_DEMO=1
fail=0
for scheme in light dark; do
  for size in 1280x800 960x600; do
    for part in screens-a screens-b dialogs; do
      echo "== $scheme $size $part"
      sed -e "s#__OUT__#${out}#" -e "s#__SCHEME__#${scheme}#" -e "s#__W__#${size%x*}#" \
          -e "s#__H__#${size#*x}#" -e "s#__PART__#${part}#" shots/steps.js \
        | nsh test shots/ShotsApp.tsx --target gpui || fail=1
    done
  done
done
exit $fail
