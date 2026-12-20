#!/usr/bin/env bash
# RS #385 M4a: regenerate the generated Compact .rul modules of the WhatsApp worker from wl/*.wl.
# Dev-only (needs bun). The committed .rul files are what the build uses; never hand-edit them.
# vendor/*.rul are verbatim copies of wa-rl (M1 54cf9df, M2 02cdbf3, M3 61e2f62) and are NOT regenerated here.
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bun="${BUN:-bun}"
for w in wa_db_bridge wa_domain_ops wa_worker_main; do
  [ -f "wl/$w.wl" ] || continue
  "$bun" tools/wlc.ts "wl/$w.wl" "$w.rul"
  echo "regenerated $w.rul"
done
# RS #479: unit harness of wl/wa_astate.wl (tests only, never linked into the worker)
"$bun" tools/wlc.ts wl/wa_astate_harness.wl tests/wa_astate_harness.rul
echo "regenerated tests/wa_astate_harness.rul"
