#!/usr/bin/env bash
# Install the RSale sample-data pre-push hook into the current clone (works for
# normal clones and linked git worktrees, and copies check-sample-data.ts beside
# the hook so it also runs when pushing from branches that predate the script).
set -euo pipefail

script_dir="$(cd "$(dirname "$0")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"
hooks_dir="$(git -C "$repo_root" rev-parse --git-path hooks)"

mkdir -p "$hooks_dir"
cp "$repo_root/scripts/hooks/pre-push" "$hooks_dir/pre-push"
cp "$repo_root/scripts/check-sample-data.ts" "$hooks_dir/check-sample-data.ts"
chmod +x "$hooks_dir/pre-push" "$hooks_dir/check-sample-data.ts"

echo "Installed sample-data pre-push hook into: $hooks_dir"
