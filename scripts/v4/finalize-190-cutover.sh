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
#   3. Relocate native/abi_bridge -> rul-core/abi_bridge (git mv), rewrite
#      rul-core/harness/Cargo.toml path deps (`../../native/abi_bridge` -> `../abi_bridge`),
#      and add `"rul-core/abi_bridge"` to root Cargo.toml workspace members.
#   4. Remove the remaining native/ tree via `git rm -rf native`.
#   5. Strip pre-cutover fallback blocks in .github/workflows/nsh-v4-app-no-rust.yml so
#      both `app` and `buildcfg` fail-closed on `"rust"`, `native/`, and `rustsale/native`.
#   6. Remove this one-shot helper script itself via `git rm`.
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
ROOT_CARGO="Cargo.toml"
HARNESS_CARGO="rul-core/harness/Cargo.toml"

[[ -f "$NSH_JSON" ]] || { echo "error: $NSH_JSON not found" >&2; exit 1; }
[[ -f "$WF" ]] || { echo "error: $WF not found" >&2; exit 1; }
[[ -f "$ROOT_CARGO" ]] || { echo "error: $ROOT_CARGO not found" >&2; exit 1; }
[[ -f "$HARNESS_CARGO" ]] || { echo "error: $HARNESS_CARGO not found" >&2; exit 1; }
if [[ ! -f native/abi_bridge/Cargo.toml && ! -f rul-core/abi_bridge/Cargo.toml ]]; then
  echo "error: neither native/abi_bridge/Cargo.toml nor rul-core/abi_bridge/Cargo.toml exists" >&2
  exit 1
fi

if git grep -n "rustsale/native" -- app/; then
  echo "error: app/ still contains rustsale/native references; merge/rebase Toa TSX-3 first (#190 §3.2 #1)" >&2
  exit 1
fi

if [[ "$MODE" == "--dry-run" ]]; then
  echo "dry-run OK: 0 rustsale/native references in app/."
  echo "Would apply:"
  echo "  1. Remove \"rust\" key from $NSH_JSON"
  echo "  2. git mv native/abi_bridge rul-core/abi_bridge, update $HARNESS_CARGO paths, add \"rul-core/abi_bridge\" to $ROOT_CARGO"
  echo "  3. git rm -rf native"
  echo "  4. Strip CUTOVER-190 fallback markers in $WF (hard fail-closed gates)"
  echo "  5. git rm -f scripts/v4/finalize-190-cutover.sh"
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

# 2. Relocate native/abi_bridge -> rul-core/abi_bridge BEFORE removing native/
if [[ -d native/abi_bridge ]]; then
  if [[ -e rul-core/abi_bridge ]]; then
    echo "error: both native/abi_bridge and rul-core/abi_bridge exist" >&2
    exit 1
  fi
  git mv native/abi_bridge rul-core/abi_bridge
fi
[[ -f rul-core/abi_bridge/Cargo.toml ]] || { echo "error: rul-core/abi_bridge/Cargo.toml missing after relocate" >&2; exit 1; }

python3 -I - "$HARNESS_CARGO" "$ROOT_CARGO" <<'PY'
import re
import sys
from pathlib import Path

harness_path = Path(sys.argv[1])
harness_text = harness_path.read_text(encoding="utf-8")
old_rel = '"../../native/abi_bridge"'
new_rel = '"../abi_bridge"'
old_count = harness_text.count(old_rel)
if old_count > 0:
    if old_count != 2:
        raise SystemExit(f"expected 2 occurrences of {old_rel} in {harness_path}, found {old_count}")
    harness_text = harness_text.replace(old_rel, new_rel)
    harness_path.write_text(harness_text, encoding="utf-8")
else:
    new_count = harness_text.count(new_rel)
    if new_count != 2:
        raise SystemExit(f"expected 2 occurrences of {new_rel} in {harness_path}, found {new_count}")

root_path = Path(sys.argv[2])
root_text = root_path.read_text(encoding="utf-8")
if '"rul-core/abi_bridge"' not in root_text:
    def add_member(match: re.Match[str]) -> str:
        inner = match.group(1).rstrip()
        sep = "" if inner.endswith(",") or not inner else ", "
        return f'members = [{inner}{sep}"rul-core/abi_bridge"]'

    updated, n = re.subn(r'^members\s*=\s*\[([^\]]*)\]', add_member, root_text, count=1, flags=re.M)
    if n != 1:
        raise SystemExit(f"expected single-line workspace members = [...] in {root_path}, found {n}")
    root_path.write_text(updated, encoding="utf-8")
PY

# 3. Remove remaining native/ tree
if [[ -d native ]]; then
  git rm -rf native >/dev/null
fi

# 4. Lock fail-closed gates in .github/workflows/nsh-v4-app-no-rust.yml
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

# 5. Self-remove this one-shot helper script
if git ls-files --error-unmatch scripts/v4/finalize-190-cutover.sh >/dev/null 2>&1; then
  git rm -f scripts/v4/finalize-190-cutover.sh >/dev/null
else
  rm -f scripts/v4/finalize-190-cutover.sh
fi

# 6. Post-apply verification
python3 -I - "$NSH_JSON" "$WF" "$ROOT_CARGO" "$HARNESS_CARGO" <<'PY'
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

root_text = Path(sys.argv[3]).read_text(encoding="utf-8")
assert '"rul-core/abi_bridge"' in root_text, "Cargo.toml missing rul-core/abi_bridge member"
try:
    import tomllib  # type: ignore
    root_toml = tomllib.loads(root_text)
    members = root_toml["workspace"]["members"]
    assert "rul-core/abi_bridge" in members, f"rul-core/abi_bridge missing from workspace.members: {members}"
except ModuleNotFoundError:
    pass

harness_text = Path(sys.argv[4]).read_text(encoding="utf-8")
assert "native/abi_bridge" not in harness_text, "rul-core/harness/Cargo.toml still references native/abi_bridge"
assert harness_text.count('"../abi_bridge"') == 2, "rul-core/harness/Cargo.toml missing ../abi_bridge paths"
PY

test -f rul-core/abi_bridge/Cargo.toml || { echo "error: rul-core/abi_bridge/Cargo.toml missing" >&2; exit 1; }
test ! -d native || { echo "error: native/ still exists" >&2; exit 1; }
! git grep -n "rustsale/native" -- app/
if command -v cargo >/dev/null 2>&1 && [[ -f Cargo.lock ]]; then
  cargo metadata --no-deps --offline --locked --format-version 1 >/dev/null
fi

echo "Cutover applied cleanly. Next steps:"
echo "  git add Cargo.toml rul-core/harness/Cargo.toml app/nsh.json .github/workflows/nsh-v4-app-no-rust.yml"
echo "  git commit -m 'chore(v4): relocate abi_bridge, remove native/, and lock Rust-free CI/packaging gates (#190)'"
echo "  git push --force-with-lease"
echo "  gh pr ready"
echo "  gh workflow run build-deb.yml --ref \$(git branch --show-current) -f distro=both -f arch=true"
