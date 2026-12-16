#!/usr/bin/env bash
# RS-V4 #344 / Epic #343 / #385 M4d (owner mandate 2026-12-14): ZERO Rust in the repository.
# Fails when:
#   (0) ANY tracked *.rs, Cargo.toml, or Cargo.lock file exists anywhere in the repo (`git ls-files`),
#   (1) the diff against the base branch adds, copies, or renames into any .rs path (--no-renames --diff-filter=AC),
#   (2) the diff modifies rul-core/conversations/src/*.rs (legacy gen-*.rs codegen),
#   (3) the diff creates any Cargo.toml or Cargo.lock file, or
#   (4) the diff adds/swaps a dependency in any Cargo.toml table (parsed with Python 3.11+ stdlib `tomllib.loads()`).
# Usage: scripts/v4/check-zero-new-rust.sh [base-ref]
#   Default when omitted: origin/$GITHUB_BASE_REF, else origin/master (if it already contains v4), else origin/v4/main.
set -euo pipefail

base="${1:-}"
if [ -z "$base" ]; then
  if [ -n "${GITHUB_BASE_REF:-}" ]; then
    base="origin/${GITHUB_BASE_REF}"
  elif git rev-parse --verify --quiet "origin/master^{commit}" >/dev/null \
       && git cat-file -e "origin/master:scripts/v4/check-zero-new-rust.sh" 2>/dev/null; then
    base="origin/master"
  elif git rev-parse --verify --quiet "origin/v4/main^{commit}" >/dev/null; then
    base="origin/v4/main"
  else
    base="origin/master"
  fi
fi
git rev-parse --verify --quiet "${base}^{commit}" >/dev/null \
  || { echo "::error::check-zero-new-rust: base ref '$base' not found (fetch it first)"; exit 2; }
mb="$(git merge-base "$base" HEAD)"
fail=0

# (0) Post-M4d (#385): strictly 0 tracked *.rs, Cargo.toml, or Cargo.lock files anywhere in the repo.
tracked_rust="$(git ls-files -- '*.rs' 'Cargo.toml' '**/Cargo.toml' 'Cargo.lock' '**/Cargo.lock')"
if [ -n "$tracked_rust" ]; then
  echo "::error::tracked Rust/Cargo files are forbidden in this repository (RS #385 M4d, 0 .rs / 0 Cargo):"
  echo "$tracked_rust" | sed 's/^/  ! /'
  fail=1
fi

# (1) Forbid any new .rs path, including paths created by `git mv` or copy (--no-renames disables rename folding).
added_rs="$(git diff --no-renames --name-only --diff-filter=AC "$mb" HEAD -- '*.rs')"
if [ -n "$added_rs" ]; then
  echo "::error::new or moved .rs files are forbidden (Epic #343, Rul only):"
  echo "$added_rs" | sed 's/^/  + /'
  fail=1
fi

# (2) Forbid edits to rul-core/conversations/src/*.rs codegen (pure deletion stays allowed).
codegen="$(git diff --no-renames --name-only "$mb" HEAD -- 'rul-core/conversations/src/*.rs' | while IFS= read -r f; do
  [ -z "$f" ] && continue
  if git cat-file -e "HEAD:$f" 2>/dev/null; then echo "$f"; fi
done)"
if [ -n "$codegen" ]; then
  echo "::error::rul-core/conversations/src/*.rs (codegen) must not be extended or edited:"
  echo "$codegen" | sed 's/^/  ~ /'
  fail=1
fi

# (3) Forbid newly created (or moved-in) Cargo.toml / Cargo.lock files anywhere in the repo.
added_tomls="$(git diff --no-renames --name-only --diff-filter=AC "$mb" HEAD -- 'Cargo.toml' '**/Cargo.toml' 'Cargo.lock' '**/Cargo.lock')"
if [ -n "$added_tomls" ]; then
  echo "::error::new Cargo.toml / Cargo.lock files are forbidden (Epic #343, Rul only):"
  echo "$added_tomls" | sed 's/^/  + /'
  fail=1
fi

# (4) Parse modified Cargo.toml files at $mb and HEAD with Python stdlib `tomllib.loads()`.
while IFS= read -r toml; do
  [ -z "$toml" ] && continue
  git cat-file -e "HEAD:$toml" 2>/dev/null || continue
  new_deps="$(python3 -I - "$mb" "$toml" <<'PY'
import subprocess
import sys
import tomllib

mb, path = sys.argv[1], sys.argv[2]

def git_show(rev: str, file_path: str) -> str:
    res = subprocess.run(
        ["git", "show", f"{rev}:{file_path}"],
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    return res.stdout

def collect_dep_tables(doc: dict) -> dict[str, dict]:
    tables: dict[str, dict] = {}
    def add(name: str, val) -> None:
        if isinstance(val, dict):
            tables[name] = dict(val)

    add("dependencies", doc.get("dependencies"))
    add("dev-dependencies", doc.get("dev-dependencies"))
    add("dev_dependencies", doc.get("dev_dependencies"))
    add("build-dependencies", doc.get("build-dependencies"))
    add("build_dependencies", doc.get("build_dependencies"))

    ws = doc.get("workspace")
    if isinstance(ws, dict):
        add("workspace.dependencies", ws.get("dependencies"))

    targets = doc.get("target")
    if isinstance(targets, dict):
        for cfg, cfg_tbl in targets.items():
            if not isinstance(cfg_tbl, dict):
                continue
            add(f"target.{cfg}.dependencies", cfg_tbl.get("dependencies"))
            add(f"target.{cfg}.dev-dependencies", cfg_tbl.get("dev-dependencies"))
            add(f"target.{cfg}.dev_dependencies", cfg_tbl.get("dev_dependencies"))
            add(f"target.{cfg}.build-dependencies", cfg_tbl.get("build-dependencies"))
            add(f"target.{cfg}.build_dependencies", cfg_tbl.get("build_dependencies"))
    return tables

def dep_package_name(key: str, val) -> str:
    if isinstance(val, dict) and isinstance(val.get("package"), str):
        return val["package"]
    return key

try:
    base_doc = tomllib.loads(git_show(mb, path))
except Exception as exc:
    print(f"failed to parse base {mb}:{path}: {exc}")
    sys.exit(0)

try:
    head_doc = tomllib.loads(git_show("HEAD", path))
except Exception as exc:
    print(f"invalid TOML in HEAD:{path}: {exc}")
    sys.exit(0)

base_tables = collect_dep_tables(base_doc)
head_tables = collect_dep_tables(head_doc)

violations: list[str] = []

for section, head_deps in sorted(head_tables.items()):
    base_deps = base_tables.get(section, {})
    is_root_dev = section in ("dev-dependencies", "dev_dependencies")
    is_target_dev = section.startswith("target.") and (
        section.endswith(".dev-dependencies") or section.endswith(".dev_dependencies")
    )
    if is_root_dev:
        # Allow unchanged move from root `dependencies` to root `dev-dependencies`.
        movable_from = base_tables.get("dependencies", {})
    elif is_target_dev:
        cfg_prefix = section.rsplit(".", 1)[0]
        movable_from = base_tables.get(f"{cfg_prefix}.dependencies", {})
    else:
        movable_from = None

    for dep_name, head_val in sorted(head_deps.items()):
        if dep_name in base_deps:
            base_val = base_deps[dep_name]
            if dep_package_name(dep_name, head_val) != dep_package_name(dep_name, base_val):
                violations.append(
                    f"{section}.{dep_name}: crate package changed ({dep_package_name(dep_name, base_val)!r} -> {dep_package_name(dep_name, head_val)!r})"
                )
            continue
        if movable_from is not None and dep_name in movable_from and head_val == movable_from[dep_name]:
            # Exact-value relocation from dependencies -> dev-dependencies in the same file is permitted.
            continue
        violations.append(f"{section}.{dep_name} = {head_val!r}")

for v in violations:
    print(v)
PY
)"
  if [ -n "$new_deps" ]; then
    echo "::error::$toml: new or swapped Cargo dependencies are forbidden (ask the owner first):"
    echo "$new_deps" | sed 's/^/  + /'
    fail=1
  fi
done < <(git diff --no-renames --name-only --diff-filter=M "$mb" HEAD -- 'Cargo.toml' '**/Cargo.toml')

if [ "$fail" -ne 0 ]; then
  echo "check-zero-new-rust: FAILED (base $mb)"
  exit 1
fi
echo "check-zero-new-rust: ok (0 tracked .rs/Cargo.toml/Cargo.lock files, no new/moved Rust vs $(git rev-parse --short "$mb"))"
