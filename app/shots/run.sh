#!/usr/bin/env bash
# Screenshot rig (nsh 0.8.1): all screens and dialogs, light/dark, 1280x800 and 960x600, demo data only.
#   cd app && shots/run.sh /path/to/out      (wrap it in `heavy-job`: it builds the GPUI host)
# Needs a display (DISPLAY set) for the GPUI window; the window stays in the background.
set -euo pipefail
cd "$(dirname "$0")/.."
out="${1:-/tmp/rustsale-shots}"
mkdir -p "$out"
sed "s#__OUT__#${out}#" shots/steps.js | RUSTSALE_DEMO=1 nsh test shots/ShotsApp.tsx --target gpui
