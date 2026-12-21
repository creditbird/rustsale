#!/usr/bin/env bash
# RS #499 M4: regenerate the generated Compact .rul modules of the Telegram worker from wl/*.wl.
# Dev-only (needs bun). The committed .rul files are what the build uses; never hand-edit them.
# vendor/*.rul are verbatim copies of tg-rl (see README.md) and are NOT regenerated here.
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bun="${BUN:-bun}"
for w in tgw_db tgw_mig tgw_ops tgw_main; do
  [ -f "wl/$w.wl" ] || continue
  "$bun" tools/wlc.ts "wl/$w.wl" "$w.rul"
  echo "regenerated $w.rul"
done
