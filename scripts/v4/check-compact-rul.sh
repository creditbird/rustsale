#!/usr/bin/env bash
# RS #448: CI gate `compact_rul_format`. Every tracked rul-core/**/*.rul (except the vendored stdlib copy under
# rul-core/vendor/stdlib/) must be written in Compact .rul, i.e. contain no canonical `node $name = ...` lines.
# Canonical lines are matched even when indented; comment lines (`#`) are ignored.
# Usage: scripts/v4/check-compact-rul.sh
# Exit: 0 clean, 1 canonical lines found, 2 usage/environment error.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
command -v git >/dev/null || { echo "::error::check-compact-rul: git not found"; exit 2; }

pattern='^[[:space:]]*node[[:space:]]+\$'
fail=0
checked=0
while IFS= read -r -d '' f; do
  case "$f" in rul-core/vendor/stdlib/*) continue ;; esac
  [ -f "$f" ] || continue
  checked=$((checked + 1))
  while IFS=: read -r line _; do
    [ -n "$line" ] || continue
    echo "::error file=${f},line=${line}::canonical 'node \$name = ...' is forbidden in rul-core (use Compact .rul: '\$name = Op ...'; see rul decompile --compact)"
    fail=1
  done < <(grep -nE "$pattern" "$f" || true)
done < <(git ls-files -z -- 'rul-core/*.rul')

if [ "$checked" -eq 0 ]; then
  echo "::error::check-compact-rul: no tracked rul-core/**/*.rul files found (wrong working directory?)"
  exit 2
fi
if [ "$fail" -ne 0 ]; then
  echo "compact_rul_format: FAILED (canonical 'node \$' lines found)"
  exit 1
fi
echo "compact_rul_format: OK (${checked} files checked, 0 canonical 'node \$' lines; rul-core/vendor/stdlib/ excluded)"
