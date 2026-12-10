#!/usr/bin/env bash
# Compare freshly captured shots with the committed baseline, pixel by pixel (ImageMagick `compare -metric AE`).
#   docs/v4/ui-baseline/compare.sh <out-dir-from-capture.sh>
# Exit 0 only when all 6 images are identical (0 differing pixels). Diff images go to <out-dir>/diff/.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
new="${1:?usage: compare.sh <out-dir>}"
mkdir -p "$new/diff"
fail=0
for f in "$here"/*.png; do
  n="$(basename "$f")"
  if [ ! -f "$new/$n" ]; then echo "MISS $n"; fail=1; continue; fi
  px="$(compare -metric AE "$f" "$new/$n" "$new/diff/$n" 2>&1)"
  px="${px%% *}"
  if [ "$px" = "0" ]; then echo "same $n"; else echo "DIFF $n ($px px)"; fail=1; fi
done
exit $fail
