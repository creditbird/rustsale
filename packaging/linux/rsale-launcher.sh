#!/bin/sh
# RSale launcher (RS #484). Installed as /usr/bin/rsale (and the compat name /usr/bin/rustsale-v4); @RUNNER@ is replaced
# at package time. It (1) limits glibc malloc arena fragmentation (RS-V4 #400), (2) moves the data directory
# ~/.local/share/rustsale-v4 -> ~/.local/share/rsale on first launch, and (3) execs the real runner (no extra process).
#
# Data directory migration, never lossy:
#   - rename(2) of the whole directory (`mv` inside one parent = atomic, never copy-then-delete);
#   - skipped while an old RSale/daemon still runs on the old directory (engine.lock held, or a process has
#     `--data-dir <old>`): then `rsale` becomes a symlink to the old directory and the move is retried next launch;
#   - if the rename fails, `rsale` stays a symlink to the old directory, so the app keeps running on the old data;
#   - if `rsale` already exists as a real directory, nothing is touched (the old directory stays as it is);
#   - after a successful move `rustsale-v4` becomes a symlink to `rsale` (old paths and old CLI defaults keep working);
#   - always works on $HOME/.local/share (the GUI's fixed data home), whatever XDG_DATA_HOME / RSALE_DATA_DIR say.
# Every decision is appended to <data home>/rsale-migration.log. RSALE_MIGRATE_MV is a test hook (replaces `mv`).
export MALLOC_ARENA_MAX="${MALLOC_ARENA_MAX:-2}"
export MALLOC_TRIM_THRESHOLD_="${MALLOC_TRIM_THRESHOLD_:-131072}"

rsale_migrate_data_dir() {
  # The Linux GUI (packaged nsh/app.json dataDir) always uses $HOME/.local/share/rsale and ignores XDG_DATA_HOME / *_DATA_DIR, so the
  # migration must target that same place regardless of those variables (otherwise the GUI opens an empty dir).
  base="${HOME:-}/.local/share"
  [ -n "${HOME:-}" ] && [ -d "$base" ] || return 0
  new="$base/rsale"
  old="$base/rustsale-v4"
  log="$base/rsale-migration.log"
  mvbin="${RSALE_MIGRATE_MV:-mv}"
  say() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)" "$*" >>"$log" 2>/dev/null || :; }

  if [ -L "$new" ]; then
    # Earlier launch could not move yet. Only an `rsale -> rustsale-v4` link is ours to upgrade.
    [ "$(readlink "$new")" = "rustsale-v4" ] && [ -d "$old" ] && [ ! -L "$old" ] || return 0
  else
    [ ! -e "$new" ] || { [ -d "$old" ] && [ ! -L "$old" ] && say "skip: $new already exists, $old left untouched"; return 0; }
    [ -d "$old" ] && [ ! -L "$old" ] || return 0
  fi

  if rsale_old_in_use "$old"; then
    [ -L "$new" ] || { ln -s rustsale-v4 "$new" 2>/dev/null && say "old RSale still running: $new -> rustsale-v4 (move retried on next launch)"; }
    return 0
  fi

  if [ -L "$new" ]; then rm -f "$new" 2>/dev/null || return 0; fi
  if "$mvbin" -T "$old" "$new" 2>/dev/null && [ -d "$new" ] && [ ! -e "$old" ]; then
    ln -s rsale "$old" 2>/dev/null
    say "migrated: renamed $old -> $new, link $old -> rsale"
  else
    ln -s rustsale-v4 "$new" 2>/dev/null
    say "rename failed: staying on $old ($new -> rustsale-v4)"
  fi
  return 0
}

# True when something still uses the old data directory (a running pre-rename RSale, its daemon or a worker).
rsale_old_in_use() {
  for lock in "$1/engine.lock" "$1/zalo-worker.lock" "$1/tg-worker.lock" "$1/daemon.lock" "$1/rustsale.instance.lock"; do
    [ -e "$lock" ] || continue
    if command -v flock >/dev/null 2>&1; then
      flock -n "$lock" true 2>/dev/null || return 0
    else
      return 0
    fi
  done
  if command -v pgrep >/dev/null 2>&1; then
    pgrep -u "$(id -u)" -f -- "--data-dir $1" >/dev/null 2>&1 && return 0
  fi
  return 1
}

# RS #536: safely sync local-api-clients.json into ~/.local/share/rsale if missing.
# Sources checked in order: rustsale-v4 (only if non-symlink dir), then com.rustsale.crm.
# Never overwrites an existing target (even []), rejects symlinks / >256 KiB / non-array JSON, writes atomically 0600.
rsale_sync_local_api_clients() {
  base="${HOME:-}/.local/share"
  [ -n "${HOME:-}" ] && [ -d "$base" ] || return 0
  new="$base/rsale"
  dst="$new/local-api-clients.json"
  log="$base/rsale-migration.log"
  say() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)" "$*" >>"$log" 2>/dev/null || :; }

  [ ! -e "$dst" ] && [ ! -L "$dst" ] || return 0

  for dir_name in rustsale-v4 com.rustsale.crm; do
    cand_dir="$base/$dir_name"
    [ -d "$cand_dir" ] && [ ! -L "$cand_dir" ] || continue
    src="$cand_dir/local-api-clients.json"
    [ -f "$src" ] && [ ! -L "$src" ] || continue
    sz="$(wc -c < "$src" 2>/dev/null | tr -d '[:space:]')"
    case "$sz" in ''|*[!0-9]*) continue ;; esac
    [ "$sz" -ge 1 ] && [ "$sz" -le 262144 ] || continue
    first="$(tr -d ' \t\r\n' < "$src" 2>/dev/null | dd bs=1 count=1 2>/dev/null)"
    [ "$first" = "[" ] || continue

    if [ ! -d "$new" ]; then
      (umask 077; mkdir -p "$new") 2>/dev/null || return 0
    fi
    tmp="$new/.local-api-clients.tmp.$$"
    if (
      umask 077
      set -C
      cat < "$src" > "$tmp" && chmod 0600 "$tmp" && ln "$tmp" "$dst" && rm -f "$tmp"
    ) 2>/dev/null; then
      say "synced local-api-clients.json from $cand_dir -> $dst"
      return 0
    else
      rm -f "$tmp" 2>/dev/null || :
    fi
  done
  return 0
}

rsale_migrate_data_dir 2>/dev/null || :
rsale_sync_local_api_clients 2>/dev/null || :
exec @RUNNER@ "$@"
