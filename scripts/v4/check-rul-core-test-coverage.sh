#!/usr/bin/env bash
# RS #706: Verify every rul-core/**/*.test.ts file is executed by a PR CI workflow
# (.github/workflows/nsh-v4-core.yml or .github/workflows/nsh-v4-app-no-rust.yml),
# or explicitly allowlisted in scripts/v4/rul-core-test-allowlist.txt with a linked #issue.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

python3 - "$@" <<'PY'
import glob
import os
import re
import sys

WORKFLOWS = sys.argv[1:] if len(sys.argv) > 1 else [
    ".github/workflows/nsh-v4-core.yml",
    ".github/workflows/nsh-v4-app-no-rust.yml",
]
ALLOWLIST_FILE = "scripts/v4/rul-core-test-allowlist.txt"

all_tests = sorted(
    p.replace(os.sep, "/")
    for p in glob.glob("rul-core/**/*.test.ts", recursive=True)
)
if not all_tests:
    print("check-rul-core-test-coverage: ERROR: found 0 rul-core/**/*.test.ts files", file=sys.stderr)
    sys.exit(1)

def strip_non_exec_lines(text: str) -> str:
    """Drop YAML comments, YAML name: titles, echo summary lines, and unquoted inline comments."""
    kept = []
    for raw in text.splitlines():
        if re.match(r"^[ \t]*#", raw):
            continue
        if re.match(r"^[ \t]*-?[ \t]*name[ \t]*:", raw):
            continue
        if re.match(r"^[ \t]*echo[ \t]", raw):
            continue
        cleaned = re.sub(r"(?<!['\"])[ \t]+#.*$", "", raw)
        kept.append(cleaned)
    return "\n".join(kept)

wf_text = ""
for wf in WORKFLOWS:
    if not os.path.isfile(wf):
        print(f"check-rul-core-test-coverage: ERROR: missing workflow {wf}", file=sys.stderr)
        sys.exit(1)
    with open(wf, "r", encoding="utf-8") as fh:
        wf_text += "\n" + strip_non_exec_lines(fh.read())

covered = set()

# 1. Explicit file references in PR workflows (e.g. rul-core/cli/cli_commands.test.ts)
for m in re.finditer(r"rul-core/[A-Za-z0-9_./-]+\.test\.ts", wf_text):
    covered.add(m.group(0))

# 2. Directory-level bun test runs (e.g. `bun test rul-core/zalo/tests/`)
for m in re.finditer(r"bun\s+test\s+[^\n#]*?(rul-core/[A-Za-z0-9_./-]+/)(?:\s|$|\"|')", wf_text):
    d = m.group(1)
    for t in all_tests:
        if t.startswith(d) and "/" not in t[len(d):]:
            covered.add(t)

# 3. Shell test runners invoked in PR workflows
if "rul-core/worker/conformance/test.sh" in wf_text:
    for t in all_tests:
        if t.startswith("rul-core/worker/conformance/"):
            covered.add(t)
    if "rul-core/worker/conformance/test.sh --lifecycle" in wf_text:
        for t in all_tests:
            if t.startswith("rul-core/worker/hold/"):
                covered.add(t)

if "rul-core/worker/client-tests/test.sh" in wf_text:
    for t in all_tests:
        if t.startswith("rul-core/worker/client-tests/"):
            covered.add(t)

# 4. Optional allowlist (each entry MUST carry a linked issue #NNN)
allowlisted = {}
if os.path.isfile(ALLOWLIST_FILE):
    with open(ALLOWLIST_FILE, "r", encoding="utf-8") as fh:
        for lineno, raw in enumerate(fh, 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            m = re.match(r"^(rul-core/\S+\.test\.ts)\s+#.*#([0-9]+)\b", line)
            if not m:
                print(
                    f"check-rul-core-test-coverage: ERROR: {ALLOWLIST_FILE}:{lineno} must be '<path> # <reason> #<issue>'",
                    file=sys.stderr,
                )
                sys.exit(1)
            path, issue = m.group(1), m.group(2)
            if path not in all_tests:
                print(
                    f"check-rul-core-test-coverage: ERROR: stale allowlist entry {path} (file does not exist)",
                    file=sys.stderr,
                )
                sys.exit(1)
            if path in covered:
                print(
                    f"check-rul-core-test-coverage: ERROR: redundant allowlist entry {path} (already covered in PR CI)",
                    file=sys.stderr,
                )
                sys.exit(1)
            allowlisted[path] = issue

uncovered = [t for t in all_tests if t not in covered and t not in allowlisted]
if uncovered:
    print(
        f"check-rul-core-test-coverage: FAIL ({len(uncovered)}/{len(all_tests)} test files not in any PR CI job):",
        file=sys.stderr,
    )
    for t in uncovered:
        print(f"  - {t}", file=sys.stderr)
    print(
        "Add each test file (or its suite directory) to .github/workflows/nsh-v4-core.yml "
        "or .github/workflows/nsh-v4-app-no-rust.yml, or allowlist with a linked #issue.",
        file=sys.stderr,
    )
    sys.exit(1)

print(
    f"check-rul-core-test-coverage: OK ({len(all_tests) - len(allowlisted)}/{len(all_tests)} covered by PR CI, "
    f"{len(allowlisted)} allowlisted)"
)
PY
