#!/usr/bin/env bash
# RS-V4 #182 (P2-8): builds `rustsale-engine` for linux-x86_64 and lays it out like the Rul worker (#188).
# Meant for GitHub Actions and the heavy-job lane, not for a dev machine (cargo build).
#
#   scripts/v4/package-engine.sh [OUT_DIR]     (default: ~/.cache/rustsale-v4/engine-pkg)
#
# Which crate: `crates/rustsale-engine` when it exists (Toro's real engine); otherwise the stub in
# `sidecars/engine-stub` (answers `ping`, exits 0 on EOF). The manifest says which one it was ("kind").
# Layout (ship OUT_DIR as the app resource directory `engine/`):
#   engine/manifest.json   schema 1: kind, git commit, one entry per platform
#   engine/SHA256SUMS      `sha256sum -c` format, paths relative to engine/
#   engine/linux-x86_64/rustsale-engine
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="${1:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rustsale-v4}/engine-pkg}"
case "$out" in
  "$root"|"$root"/*) echo "refusing to write build output inside the repo: $out" >&2; exit 2 ;;
esac
[ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || { echo "package-engine.sh builds linux-x86_64 only (other platforms: native runners, #182 follow-up)" >&2; exit 2; }

tdir="${CARGO_TARGET_DIR:-${RUSTSALE_V4_OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/rustsale-v4}/engine-target}"
if [ -f "$root/crates/rustsale-engine/Cargo.toml" ]; then
  kind=real
  CARGO_TARGET_DIR="$tdir" cargo build --release --locked -p rustsale-engine --manifest-path "$root/Cargo.toml" >&2
else
  kind=stub
  CARGO_TARGET_DIR="$tdir" cargo build --release --locked --manifest-path "$root/sidecars/engine-stub/Cargo.toml" >&2
fi
bin="$tdir/release/rustsale-engine"
[ -s "$bin" ] || { echo "missing build output: $bin" >&2; exit 1; }

rm -rf "$out"
mkdir -p "$out/linux-x86_64"
install -m 0755 "$bin" "$out/linux-x86_64/rustsale-engine"
sum="$(sha256sum "$out/linux-x86_64/rustsale-engine" | cut -d' ' -f1)"
size="$(stat -c %s "$out/linux-x86_64/rustsale-engine")"
commit="${RUSTSALE_GIT_COMMIT:-$(git -C "$root" rev-parse HEAD 2>/dev/null || echo unknown)}"
echo "linux-x86_64  kind=$kind  $size B  sha256=$sum" >&2
( cd "$out" && find . -type f -path './*/*' ! -name manifest.json | sed 's|^\./||' | LC_ALL=C sort | xargs sha256sum > SHA256SUMS )
cat > "$out/manifest.json" <<JSON
{
  "schema": 1,
  "name": "rustsale-engine",
  "kind": "$kind",
  "protocol": "docs/v4/WORKER_PROTOCOL.md",
  "git_commit": "$commit",
  "platforms": {
    "linux-x86_64": {"file": "linux-x86_64/rustsale-engine", "size": $size, "sha256": "$sum"}
  }
}
JSON
echo "$out"
