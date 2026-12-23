#!/usr/bin/env bash
# RS #571 Wave 3: regenerate the generated Compact .rul modules of the Email worker from wl/*.wl.
# Dev-only (needs bun). The committed .rul files are what the build uses; never hand-edit them.
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bun="${BUN:-bun}"
for w in em_vault em_mime em_imap em_oauth em_db em_ops em_main; do
  [ -f "wl/$w.wl" ] || continue
  "$bun" ../tg/tools/wlc.ts "wl/$w.wl" "$w.rul"
  echo "regenerated $w.rul"
done
