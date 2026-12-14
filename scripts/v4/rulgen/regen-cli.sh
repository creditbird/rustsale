#!/usr/bin/env bash
# RS-V4 #347: regenerate rul-core/cli/*.rls from the *.rsl sources (RSL -> Rul, TypeScript generator, 0 Rust).
#   regen-cli.sh          rewrite the .rls files
#   regen-cli.sh --check  exit 1 if any generated .rls differs from its .rsl source (CI freshness guard)
# cli_commands.rls / cli_help.rls are hand-maintained Rul (no .rsl) and are never touched.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cli="$here/../../../rul-core/cli"
mode="${1:-write}"
rc=0
if [ "$mode" = "--check" ]; then
  tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
  mkdir -p "$tmp/test"; cp "$cli"/*.rsl "$tmp/"; cp "$cli"/test/*.rsl "$tmp/test/"
  for src in "$tmp"/*.rsl "$tmp"/test/*.rsl; do bun "$here/rsl.ts" "$src" >/dev/null 2>&1; done
  for gen in "$tmp"/*.rls "$tmp"/test/*.rls; do
    rel="${gen#"$tmp"/}"
    if ! cmp -s "$gen" "$cli/$rel"; then echo "STALE: rul-core/cli/$rel (run scripts/v4/rulgen/regen-cli.sh)"; rc=1; fi
  done
else
  for src in "$cli"/*.rsl "$cli"/test/*.rsl; do bun "$here/rsl.ts" "$src"; done
fi
exit "$rc"
