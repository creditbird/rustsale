#!/usr/bin/env bash
# RS #484: tests the data-directory migration of rsale-launcher.sh on fake HOMEs in a mktemp dir (never the real data).
# Cases: success, target already exists, rename fails, old RSale still running, retry after running, explicit data dir.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
stop_holder() { [[ -n "${HOLD_PID:-}" ]] || return 0; pkill -P "$HOLD_PID" 2>/dev/null || true; kill "$HOLD_PID" 2>/dev/null || true; wait "$HOLD_PID" 2>/dev/null || true; HOLD_PID=; }
trap 'stop_holder; rm -rf "$T"' EXIT
fail=0
ok() { echo "PASS: $*"; }
bad() { echo "FAIL: $*" >&2; fail=1; }

# A launcher whose runner is a stub that prints a marker, so exec works without the GUI.
printf '#!/bin/sh\necho RAN "$@"\n' > "$T/runner"; chmod +x "$T/runner"
sed "s#@RUNNER@#$T/runner#" "$HERE/rsale-launcher.sh" > "$T/rsale"; chmod +x "$T/rsale"

mkhome() { # $1 name; makes $T/$1/.local/share/rustsale-v4 with a fake DB and WA session
  local d="$T/$1/.local/share/rustsale-v4"
  mkdir -p "$d/whatsapp-sessions/acc1" "$d/zalo"
  echo "db-$1" > "$d/rustsale.db"; echo "wa-$1" > "$d/whatsapp-sessions/acc1/creds.json"; echo "z-$1" > "$d/zalo/session.json"
  echo "$T/$1"
}
run() { env -i PATH="$PATH" HOME="$1" "${@:2}" "$T/rsale" --smoke; }

# 1. success: whole dir renamed, old name becomes a symlink, data identical, log written.
H="$(mkhome ok)"; D="$H/.local/share"
inode_before="$(stat -c %i "$D/rustsale-v4")"
[[ "$(run "$H")" == "RAN --smoke" ]] || bad "1 runner not executed"
[[ -d "$D/rsale" && ! -L "$D/rsale" ]] && [[ "$(stat -c %i "$D/rsale")" == "$inode_before" ]] && ok "1 renamed in place (same inode, atomic)" || bad "1 not renamed in place"
[[ -L "$D/rustsale-v4" && "$(readlink "$D/rustsale-v4")" == "rsale" ]] && ok "1 rustsale-v4 -> rsale symlink" || bad "1 no back-link"
[[ "$(cat "$D/rsale/rustsale.db")" == db-ok && "$(cat "$D/rsale/whatsapp-sessions/acc1/creds.json")" == wa-ok && "$(cat "$D/rsale/zalo/session.json")" == z-ok ]] && ok "1 DB + WA + Zalo files intact" || bad "1 data differs"
grep -q 'migrated' "$D/rsale-migration.log" && ok "1 log written" || bad "1 no log"
run "$H" >/dev/null; [[ "$(cat "$D/rsale/rustsale.db")" == db-ok ]] && ok "1 second launch is a no-op" || bad "1 second launch"

# 2. target exists: nothing touched, old dir kept, no data lost.
H="$(mkhome exists)"; D="$H/.local/share"; mkdir -p "$D/rsale"; echo keep > "$D/rsale/marker"
run "$H" >/dev/null
[[ "$(cat "$D/rsale/marker")" == keep && ! -L "$D/rustsale-v4" && "$(cat "$D/rustsale-v4/rustsale.db")" == db-exists && ! -e "$D/rsale/rustsale.db" ]] && ok "2 target exists: both dirs untouched" || bad "2 target-exists handling"
grep -q 'skip' "$D/rsale-migration.log" && ok "2 log says skip" || bad "2 no skip log"

# 3. rename fails: old dir stays, rsale -> rustsale-v4 so the app keeps the old data.
H="$(mkhome fail)"; D="$H/.local/share"
[[ "$(run "$H" RSALE_MIGRATE_MV=/bin/false)" == "RAN --smoke" ]] || bad "3 runner not executed"
[[ -d "$D/rustsale-v4" && ! -L "$D/rustsale-v4" && "$(cat "$D/rustsale-v4/rustsale.db")" == db-fail ]] && ok "3 old data in place" || bad "3 old data moved"
[[ -L "$D/rsale" && "$(readlink "$D/rsale")" == "rustsale-v4" && "$(cat "$D/rsale/rustsale.db")" == db-fail ]] && ok "3 rsale -> rustsale-v4 serves old data" || bad "3 fallback link"
grep -q 'rename failed' "$D/rsale-migration.log" && ok "3 log says rename failed" || bad "3 no failure log"
run "$H" >/dev/null   # retry with a working mv upgrades the link to a real rename
[[ -d "$D/rsale" && ! -L "$D/rsale" && -L "$D/rustsale-v4" && "$(cat "$D/rsale/rustsale.db")" == db-fail ]] && ok "3 next launch completes the move" || bad "3 retry"

# 4. old RSale still running (lock held): no move; link only; later launch moves.
H="$(mkhome busy)"; D="$H/.local/share"; : > "$D/rustsale-v4/engine.lock"
flock "$D/rustsale-v4/engine.lock" sleep 60 & HOLD_PID=$!; sleep 0.3
run "$H" >/dev/null
[[ -d "$D/rustsale-v4" && ! -L "$D/rustsale-v4" && -L "$D/rsale" ]] && ok "4 running old instance: not moved, link only" || bad "4 moved under a running instance"
stop_holder
run "$H" >/dev/null
[[ -d "$D/rsale" && ! -L "$D/rsale" && -L "$D/rustsale-v4" && "$(cat "$D/rsale/rustsale.db")" == db-busy ]] && ok "4 moved once the old instance is gone" || bad "4 retry after stop"

# 5. RSALE_DATA_DIR set: the GUI ignores it, so the launcher still migrates $HOME/.local/share.
H="$(mkhome explicit)"; D="$H/.local/share"
run "$H" RSALE_DATA_DIR="$T/elsewhere" >/dev/null
[[ -d "$D/rsale" && ! -L "$D/rsale" && -L "$D/rustsale-v4" ]] && ok "5 RSALE_DATA_DIR set: still migrates the GUI's fixed dir" || bad "5 env set"

# 6. fresh install (no old dir): nothing created.
H="$T/fresh"; mkdir -p "$H/.local/share"; run "$H" >/dev/null
[[ ! -e "$H/.local/share/rsale" && ! -e "$H/.local/share/rustsale-v4" ]] && ok "6 fresh install: no dirs created by the launcher" || bad "6 fresh"

# 7. RS #536: zalo-worker.lock / tg-worker.lock / daemon.lock held -> skip move, symlink only.
for lname in zalo-worker.lock tg-worker.lock daemon.lock; do
  H="$(mkhome "busy-$lname")"; D="$H/.local/share"; : > "$D/rustsale-v4/$lname"
  flock "$D/rustsale-v4/$lname" sleep 60 & HOLD_PID=$!; sleep 0.3
  run "$H" >/dev/null
  [[ -d "$D/rustsale-v4" && ! -L "$D/rustsale-v4" && -L "$D/rsale" ]] && ok "7 $lname held: not moved, link only" || bad "7 $lname moved while held"
  stop_holder
done

# 8. RS #536: local-api-clients.json synced from com.rustsale.crm -> rsale (0600, source untouched, logged).
H="$T/sync-crm"; D="$H/.local/share"
mkdir -p "$D/rsale" "$D/com.rustsale.crm"
printf '[{"name":"cli","sha256":"%064d","scopes":["admin"]}]\n' 0 > "$D/com.rustsale.crm/local-api-clients.json"
run "$H" >/dev/null
[[ -f "$D/rsale/local-api-clients.json" && "$(stat -c %a "$D/rsale/local-api-clients.json")" == "600" ]] && ok "8 synced from com.rustsale.crm with mode 0600" || bad "8 sync from com.rustsale.crm failed"
cmp -s "$D/com.rustsale.crm/local-api-clients.json" "$D/rsale/local-api-clients.json" && ok "8 synced bytes identical and source untouched" || bad "8 synced bytes differ"
grep -q 'synced local-api-clients.json' "$D/rsale-migration.log" && ok "8 sync logged" || bad "8 sync not logged"

# 9. RS #536: existing target local-api-clients.json (even []) is NEVER overwritten.
H="$T/sync-nooverwrite"; D="$H/.local/share"
mkdir -p "$D/rsale" "$D/com.rustsale.crm"
printf '[]\n' > "$D/rsale/local-api-clients.json"
printf '[{"name":"old"}]\n' > "$D/com.rustsale.crm/local-api-clients.json"
run "$H" >/dev/null
[[ "$(cat "$D/rsale/local-api-clients.json")" == "[]" ]] && ok "9 existing [] target not overwritten" || bad "9 overwrote existing target"

# 10. RS #536: symlink source or invalid non-array or >256 KiB source is rejected.
H="$T/sync-reject"; D="$H/.local/share"
mkdir -p "$D/rsale" "$D/com.rustsale.crm"
printf '[{"name":"secret"}]\n' > "$T/outside.json"
ln -s "$T/outside.json" "$D/com.rustsale.crm/local-api-clients.json"
run "$H" >/dev/null
[[ ! -e "$D/rsale/local-api-clients.json" ]] && ok "10 symlink source rejected" || bad "10 accepted symlink source"
rm -f "$D/com.rustsale.crm/local-api-clients.json"
printf '{"not":"array"}\n' > "$D/com.rustsale.crm/local-api-clients.json"
run "$H" >/dev/null
[[ ! -e "$D/rsale/local-api-clients.json" ]] && ok "10 non-array JSON rejected" || bad "10 accepted non-array"
python3 -c 'import sys; sys.stdout.write("[" + " " * 262200 + "]")' > "$D/com.rustsale.crm/local-api-clients.json"
run "$H" >/dev/null
[[ ! -e "$D/rsale/local-api-clients.json" ]] && ok "10 >256 KiB source rejected" || bad "10 accepted oversized source"

# 11. RS #740: atomic migration preserves rsale.db, legacy rustsale.db, and per-user users/<uid>/rsale.db intact.
H="$T/multi-user"; D="$H/.local/share"
mkdir -p "$D/rustsale-v4/users/user-sample-01" "$D/rustsale-v4/users/user-sample-02"
echo "root-rsale-db" > "$D/rustsale-v4/rsale.db"
echo "legacy-rustsale-db" > "$D/rustsale-v4/rustsale.db"
echo "u1-db" > "$D/rustsale-v4/users/user-sample-01/rsale.db"
echo "u2-db" > "$D/rustsale-v4/users/user-sample-02/rsale.db"
inode_mu="$(stat -c %i "$D/rustsale-v4")"
[[ "$(run "$H")" == "RAN --smoke" ]] || bad "11 runner not executed"
[[ -d "$D/rsale" && ! -L "$D/rsale" && "$(stat -c %i "$D/rsale")" == "$inode_mu" && -L "$D/rustsale-v4" && "$(readlink "$D/rustsale-v4")" == "rsale" ]] && ok "11 multi-user dir renamed atomically" || bad "11 atomic rename failed"
[[ "$(cat "$D/rsale/rsale.db")" == "root-rsale-db" && "$(cat "$D/rsale/rustsale.db")" == "legacy-rustsale-db" && "$(cat "$D/rsale/users/user-sample-01/rsale.db")" == "u1-db" && "$(cat "$D/rsale/users/user-sample-02/rsale.db")" == "u2-db" ]] && ok "11 rsale.db + legacy rustsale.db + users/<uid>/rsale.db intact" || bad "11 multi-user DB files differ"
run "$H" >/dev/null
[[ "$(cat "$D/rsale/rsale.db")" == "root-rsale-db" && "$(cat "$D/rsale/users/user-sample-01/rsale.db")" == "u1-db" ]] && ok "11 second launch is a no-op" || bad "11 second launch"

exit "$fail"
