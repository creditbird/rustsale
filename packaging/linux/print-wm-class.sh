#!/usr/bin/env bash
# Starts <command> under the current X display and prints WM_CLASS of every window it opens (run it inside xvfb-run).
# Informational: used by the .deb workflow to show the class the desktop entry's StartupWMClass has to match.
set -uo pipefail
"$1" >/dev/null 2>&1 &
pid=$!
sleep 8
for w in $(xwininfo -root -children | awk '/^ *0x/ {print $1}'); do xprop -id "$w" WM_CLASS 2>/dev/null; done | sort -u
kill "$pid" 2>/dev/null || true
