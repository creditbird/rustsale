#!/usr/bin/env bash
# P2-9 repro: SIGKILL of only the `nsh test` runner leaves nsh-tui-host and its children running.
# Kills by PID only (never by name). Needs nsh on PATH; no Rust. Run from this directory.
set -u
cd "$(dirname "$0")"
cat > Hold.test.ts <<'T'
import { open, test } from "nsh/test";
test("hold", async () => { await open("./App.tsx", { width: 800, height: 600 }); await new Promise((r) => setTimeout(r, 25000)); });
T
nsh test --target tui > /tmp/p29.log 2>&1 &
RUNNER=$!
sleep 8
HOST=$(pgrep -P "$RUNNER" -f nsh-tui-host | head -1)
CAT=$(pgrep -P "$HOST" -x cat | head -1)
SLP=$(pgrep -P "$HOST" -x sleep | head -1)
echo "runner=$RUNNER host=$HOST cat=$CAT sleep=$SLP"
kill -9 "$RUNNER"; sleep 3
echo "after SIGKILL of the runner (expect all gone; NSH 0.8.1 leaves them with PPID 1):"
ps -o pid,ppid,stat,cmd -p "$HOST,$CAT,$SLP" | cut -c1-110
kill -9 "$SLP" "$CAT" "$HOST" 2>/dev/null   # cleanup, by PID
rm -f Hold.test.ts
