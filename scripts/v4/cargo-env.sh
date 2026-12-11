#!/usr/bin/env bash
# Shared Cargo target dir + sccache setup for RustSale v4 worktrees (issue #156).
#
# Prevents `wt-rsv4-*` worktrees from recompiling the same 400+ crates (rustsale-core,
# whatsapp-rust, diesel, nsh-core, nsh-testing, quickjs-jit-sys) on every `heavy-job` turn.
#
# Usage:
#   source scripts/v4/cargo-env.sh                 # export into current shell
#   scripts/v4/cargo-env.sh <command...>           # run command with shared env
#   scripts/v4/cargo-env.sh --print                # print resolved variables

_rsv4_setup_env() {
  local script_dir repo_root common_dir parent_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  repo_root="$(cd "$script_dir/../.." && pwd)"
  common_dir="$(git -C "$repo_root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  if [ -n "$common_dir" ]; then
    # common_dir is <main-repo>/.git -> parent of <main-repo> holds shared .target-rustsale-v4
    parent_dir="$(dirname "$(dirname "$common_dir")")"
  else
    parent_dir="$(dirname "$repo_root")"
  fi

  export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-${parent_dir}/.target-rustsale-v4}"

  if [ -z "${RUSTC_WRAPPER:-}" ] && command -v sccache >/dev/null 2>&1; then
    export RUSTC_WRAPPER="$(command -v sccache)"
    export SCCACHE_DIR="${SCCACHE_DIR:-${parent_dir}/.sccache-rustsale-v4}"
    export SCCACHE_CACHE_SIZE="${SCCACHE_CACHE_SIZE:-20G}"
    # sccache cannot cache incremental rustc invocations; disabling incremental lets
    # sccache reuse compiled crates across every wt-rsv4-* worktree.
    export CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-0}"
  fi
}

_rsv4_setup_env
unset -f _rsv4_setup_env

# If executed (not sourced), either print the env or exec the requested command.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  if [ "${1:-}" = "--print" ] || [ $# -eq 0 ]; then
    printf 'CARGO_TARGET_DIR=%s\n' "${CARGO_TARGET_DIR:-}"
    printf 'RUSTC_WRAPPER=%s\n' "${RUSTC_WRAPPER:-}"
    printf 'SCCACHE_DIR=%s\n' "${SCCACHE_DIR:-}"
    printf 'SCCACHE_CACHE_SIZE=%s\n' "${SCCACHE_CACHE_SIZE:-}"
    printf 'CARGO_INCREMENTAL=%s\n' "${CARGO_INCREMENTAL:-}"
  else
    exec "$@"
  fi
fi
