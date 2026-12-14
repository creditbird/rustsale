#!/usr/bin/env bash
# RS-V4 #344 / Epic #343 (owner mandate 2026-12-14): no new Rust.
# Fails when the diff against the base branch
#   (1) adds a .rs file,
#   (2) modifies rul-core/conversations/src/*.rs (the gen-*.rs codegen), or
#   (3) adds a dependency line to a [dependencies]/[dev-dependencies]/[build-dependencies]/
#       [workspace.dependencies]/[target.*.dependencies] table of any Cargo.toml.
# Deleting or shrinking existing Rust stays allowed.
# Usage: scripts/v4/check-zero-new-rust.sh [base-ref]   (default: origin/$GITHUB_BASE_REF, else origin/v4/main)
set -euo pipefail

base="${1:-}"
if [ -z "$base" ]; then
  if [ -n "${GITHUB_BASE_REF:-}" ]; then base="origin/${GITHUB_BASE_REF}"; else base="origin/v4/main"; fi
fi
git rev-parse --verify --quiet "${base}^{commit}" >/dev/null \
  || { echo "::error::check-zero-new-rust: base ref '$base' not found (fetch it first)"; exit 2; }
mb="$(git merge-base "$base" HEAD)"
fail=0

added_rs="$(git diff --name-only --diff-filter=A "$mb" HEAD -- '*.rs')"
if [ -n "$added_rs" ]; then
  echo "::error::new .rs files are forbidden (Epic #343, Rul only):"
  echo "$added_rs" | sed 's/^/  + /'
  fail=1
fi

codegen="$(git diff --name-only "$mb" HEAD -- 'rul-core/conversations/src/*.rs' | while read -r f; do
  [ -z "$f" ] && continue
  # a pure deletion is allowed; any file still present that changed is not
  if [ -e "$f" ]; then echo "$f"; fi
done)"
if [ -n "$codegen" ]; then
  echo "::error::rul-core/conversations/src/*.rs (codegen) must not be extended or edited:"
  echo "$codegen" | sed 's/^/  ~ /'
  fail=1
fi

while IFS= read -r toml; do
  [ -z "$toml" ] && continue
  [ -e "$toml" ] || continue
  # A line that is only moved between tables (removed and added with the same text) is not a new dependency.
  new_deps="$(git diff -U0 "$mb" HEAD -- "$toml" | python3 -I -c '
import re, sys
path = sys.argv[1]
added, removed = [], set()
for raw in sys.stdin:
    line = raw.rstrip("\n")
    if line.startswith(("+++", "---", "@@")):
        continue
    if line.startswith("+"):
        added.append(line[1:])
    elif line.startswith("-"):
        removed.add(line[1:].strip())
tables, table = {}, None
with open(path, encoding="utf-8") as fh:
    for raw in fh:
        text = raw.rstrip("\n")
        m = re.match(r"^\[(.+?)\]\s*$", text.strip())
        if m:
            table = m.group(1)
            continue
        tables.setdefault(text, []).append(table)
dep_table = re.compile(r"(^|\.)((dev|build)-)?dependencies(\.|$)")
for line in added:
    s = line.strip()
    if not s or s.startswith("#") or s in removed:
        continue
    if s.startswith("["):
        if re.match(r"^\[.*dependencies\.[^\]]+\]$", s):
            print(s)
        continue
    if not re.match(r"^[A-Za-z0-9_.\"-]+\s*=", s):
        continue
    for t in tables.get(line, []):
        if t and dep_table.search(t):
            print(f"{t}: {s}")
            break
' "$toml")"
  if [ -n "$new_deps" ]; then
    echo "::error::$toml: new dependency lines are forbidden (ask the owner first):"
    echo "$new_deps" | sed 's/^/  + /'
    fail=1
  fi
done < <(git diff --name-only --diff-filter=AM "$mb" HEAD -- 'Cargo.toml' '**/Cargo.toml')

if [ "$fail" -ne 0 ]; then
  echo "check-zero-new-rust: FAILED (base $mb)"
  exit 1
fi
echo "check-zero-new-rust: ok (no new .rs, no codegen edits, no new Cargo dependency vs $(git rev-parse --short "$mb"))"
