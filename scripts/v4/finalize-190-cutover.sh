#!/usr/bin/env bash
# One-command final cutover helper for RS-V4 #190 (Phase C).
# Run after Toa TSX-3 (0 `rustsale/native` imports in app/) and PR #327 are merged into v4/main
# and this branch is rebased onto origin/v4/main:
#   scripts/v4/finalize-190-cutover.sh --dry-run
#   scripts/v4/finalize-190-cutover.sh --apply
#
# Actions under --apply:
#   1. Verify 0 `rustsale/native` references remain in app/ (fail-closed).
#   2. Remove `"rust"` from app/nsh.json.
#   3. Remove native/ via `git rm -rf native`.
#   4. Strip pre-cutover fallback blocks in .github/workflows/nsh-v4-app-no-rust.yml so
#      both `app` and `buildcfg` fail-closed on `"rust"`, `native/`, and `rustsale/native`.
#   5. Remove this one-shot helper script itself via `git rm`.
set -euo pipefail

MODE="${1:---dry-run}"
case "$MODE" in
  --dry-run|--apply) ;;
  *)
    echo "usage: $0 [--dry-run|--apply]" >&2
    exit 2
    ;;
esac

REPO="$(git rev-parse --show-toplevel)"
cd "$REPO"

NSH_JSON="app/nsh.json"
WF=".github/workflows/nsh-v4-app-no-rust.yml"

[[ -f "$NSH_JSON" ]] || { echo "error: $NSH_JSON not found" >&2; exit 1; }
[[ -f "$WF" ]] || { echo "error: $WF not found" >&2; exit 1; }

if git grep -n "rustsale/native" -- app/; then
  echo "error: app/ still contains rustsale/native references; merge/rebase Toa TSX-3 first (#190 §3.2 #1)" >&2
  exit 1
fi

if [[ "$MODE" == "--dry-run" ]]; then
  echo "dry-run OK: 0 rustsale/native references in app/."
  echo "Would apply:"
  echo "  1. Remove \"rust\" key from $NSH_JSON"
  echo "  2. git rm -rf native"
  echo "  3. Strip CUTOVER-190 fallback markers in $WF (hard fail-closed gates)"
  echo "  4. git rm -f scripts/v4/finalize-190-cutover.sh"
  exit 0
fi

# 1. Remove "rust" from app/nsh.json
python3 -I - "$NSH_JSON" <<'PY'
import json
import sys
from pathlib import Path

p = Path(sys.argv[1])
data = json.loads(p.read_text(encoding="utf-8"))
data.pop("rust", None)
p.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
PY

# 2. Remove native/
if [[ -d native ]]; then
  git rm -rf native >/dev/null
fi

# 3. Lock fail-closed gates in .github/workflows/nsh-v4-app-no-rust.yml
python3 -I - "$WF" <<'PY'
import re
import sys
from pathlib import Path

p = Path(sys.argv[1])
text = p.read_text(encoding="utf-8")

app_block = re.compile(
    r"^[ \t]*# CUTOVER-190-APP-FALLBACK-START\n.*?^[ \t]*# CUTOVER-190-APP-FALLBACK-END\n",
    re.M | re.S,
)
app_replacement = (
    "          else\n"
    "            echo '::error::app/nsh.json must not declare \"rust\" (#190)'\n"
    "            exit 1\n"
)
text, n1 = app_block.subn(app_replacement, text)
if n1 != 1:
    raise SystemExit(f"expected 1 CUTOVER-190-APP-FALLBACK block, found {n1}")

buildcfg_block = re.compile(
    r"^[ \t]*# CUTOVER-190-BUILDCFG-GUARD-START\n.*?^[ \t]*# CUTOVER-190-BUILDCFG-GUARD-END\n",
    re.M | re.S,
)
text, n2 = buildcfg_block.subn("", text)
if n2 != 1:
    raise SystemExit(f"expected 1 CUTOVER-190-BUILDCFG-GUARD block, found {n2}")

assert "CUTOVER-190-" not in text, "unreplaced CUTOVER-190 marker remains"
p.write_text(text, encoding="utf-8")
PY

# 4. Self-remove this one-shot helper script
if git ls-files --error-unmatch scripts/v4/finalize-190-cutover.sh >/dev/null 2>&1; then
  git rm -f scripts/v4/finalize-190-cutover.sh >/dev/null
else
  rm -f scripts/v4/finalize-190-cutover.sh
fi

# 5. Post-apply verification
python3 -I - "$NSH_JSON" "$WF" <<'PY'
import json
import sys
from pathlib import Path

cfg = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
assert "rust" not in cfg, "app/nsh.json still has 'rust'"
wf_text = Path(sys.argv[2]).read_text(encoding="utf-8")
assert "CUTOVER-190-" not in wf_text
try:
    import yaml  # type: ignore
    yaml.safe_load(wf_text)
except ModuleNotFoundError:
    pass
PY

test ! -d native || { echo "error: native/ still exists" >&2; exit 1; }
! git grep -n "rustsale/native" -- app/

echo "Cutover applied cleanly. Next steps:"
echo "  git add app/nsh.json .github/workflows/nsh-v4-app-no-rust.yml"
echo "  git commit -m 'chore(v4): remove native/ and lock Rust-free CI/packaging gates (#190)'"
echo "  git push --force-with-lease"
echo "  gh pr ready"
echo "  gh workflow run build-deb.yml --ref \$(git branch --show-current) -f distro=both -f arch=true"
