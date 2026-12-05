#!/usr/bin/env bash
# Builds the compiled cloak-runtime sidecar (CloakBrowser, pinned in package.json) and puts it at <dest-dir>/cloak-runtime.
# Usage: build-sidecar.sh <dest-dir>      (dest-dir is the nsh app directory, next to the runner)
# The runner finds it there: default_sidecar_path() in crates/rustsale-core/src/scrapers/browser.rs tries
# <dir of the runner>/cloak-runtime first (issue #111). Gates, in order, all from scripts/build-cloak-runtime.ts:
# scripts/assert-portable-sidecar.ts (no leaked build paths), then scripts/smoke-test-compiled-sidecar.ts (clean room,
# skipped on CI runners; RUN_CLEAN_ROOM_SMOKE=1 forces it). Needs bun and a Rust toolchain (host triple detection).
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

DEST="${1:?usage: build-sidecar.sh <dest-dir>}"
command -v bun >/dev/null 2>&1 || { echo "bun is required to build the cloak-runtime sidecar" >&2; exit 1; }
mkdir -p "$DEST"
SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT

cd "$REPO"
[[ -d node_modules ]] || bun install --frozen-lockfile
# Compile into scratch, not into the repo: only the final copy lands in the package tree.
CLOAK_RUNTIME_OUT_DIR="$SCRATCH" bun run scripts/build-cloak-runtime.ts >/dev/null
BUILT="$(find "$SCRATCH" -maxdepth 1 -type f -name 'cloak-runtime-*' | head -n1)"
[[ -n "$BUILT" ]] || { echo "build-cloak-runtime.ts produced no binary in $SCRATCH" >&2; exit 1; }
install -m 0755 "$BUILT" "$DEST/cloak-runtime"
assert_sidecar "$DEST"
echo "sidecar: $DEST/cloak-runtime ($(du -h "$DEST/cloak-runtime" | cut -f1))" >&2
