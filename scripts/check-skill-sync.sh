#!/usr/bin/env bash
# RS #598: skills/rsale/SKILL.md is the single source. Fails when the rsale-cli mirror drifts,
# the skill exceeds its size budget, or its command groups differ from cli_help.rul.
set -euo pipefail
export LC_ALL=C
cd "$(dirname "$0")/.."

SRC=skills/rsale/SKILL.md
MIRROR=skills/rsale-cli/SKILL.md
HELP=rul-core/cli/cli_help.rul
MAX_LINES=65
MAX_TOKENS=750
FUTURE="agent" # groups allowed in the skill before cli_help.rul ships them
rc=0
fail() { echo "FAIL: $*" >&2; rc=1; }

for f in "$SRC" "$MIRROR" "$HELP"; do
  [ -f "$f" ] || { echo "FAIL: missing $f" >&2; exit 1; }
done

# 1. Mirror: identical except the frontmatter name line.
[ "$(sed -n 2p "$SRC")" = "name: rsale" ] || fail "$SRC line 2 must be 'name: rsale'"
[ "$(sed -n 2p "$MIRROR")" = "name: rsale-cli" ] || fail "$MIRROR line 2 must be 'name: rsale-cli'"
diff <(sed 2d "$SRC") <(sed 2d "$MIRROR") >&2 || fail "$MIRROR differs from $SRC (run: sed '2s/.*/name: rsale-cli/' $SRC > $MIRROR)"

# 2. Budget. Token estimate = ceil(bytes / 3.3), calibrated on cl100k/o200k (~3.4 bytes per token here).
lines=$(wc -l <"$SRC")
bytes=$(wc -c <"$SRC")
tokens=$(((bytes * 10 + 32) / 33))
[ "$lines" -le "$MAX_LINES" ] || fail "$SRC has $lines lines (max $MAX_LINES)"
[ "$tokens" -lt "$MAX_TOKENS" ] || fail "$SRC is ~$tokens tokens (must be < $MAX_TOKENS)"

# 3. Groups: top-level help in cli_help.rul <-> bullets under '## Groups'.
help_groups=$(grep -m1 '^data seg 0 "' "$HELP" |
  awk '{ n = split($0, l, /\\n/); on = 0
         for (i = 1; i <= n; i++) {
           if (l[i] ~ /^Groups /) { on = 1; continue }
           if (!on) continue
           if (l[i] !~ /^  /) break
           s = substr(l[i], 3)
           while (match(s, /^[a-z-]+, /)) { print substr(s, 1, RLENGTH - 2); s = substr(s, RLENGTH + 1) }
           if (match(s, /^[a-z-]+/)) print substr(s, 1, RLENGTH)
         } }' | sort -u)
skill_groups=$(awk '/^## / { on = ($0 == "## Groups"); next } on && /^- `/' "$SRC" |
  sed 's/:.*//' | grep -o '`[a-z-]*`' | tr -d '`' | sort -u)
[ -n "$help_groups" ] || fail "no groups parsed from $HELP"
[ -n "$skill_groups" ] || fail "no groups parsed from $SRC"

missing=$(comm -23 <(echo "$help_groups") <(echo "$skill_groups") | xargs)
extra=$(comm -13 <(echo "$help_groups") <(echo "$skill_groups") | grep -vxF "$FUTURE" | xargs || true)
[ -z "$missing" ] || fail "groups in $HELP but not in $SRC: $missing"
[ -z "$extra" ] || fail "groups in $SRC but not in $HELP: $extra"

[ "$rc" -eq 0 ] && echo "OK: skills in sync; $lines lines, ~$tokens tokens, $(echo "$help_groups" | wc -l) CLI groups"
exit "$rc"
