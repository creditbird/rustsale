#!/usr/bin/env python3
"""Runs the worker under syscount.py (a `strace -c` stand-in) for db.open + N leads.page calls (one at a time) and
prints the syscall summary. Usage: strace_calls.py <worker> <workdir with bench.db> [N] [op]"""
import json, os, subprocess, sys

exe, cwd = sys.argv[1], sys.argv[2]
n = int(sys.argv[3]) if len(sys.argv) > 3 else 1000
op = sys.argv[4] if len(sys.argv) > 4 else "leads.page"
p = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "syscount.py"), exe], cwd=cwd,
                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)

def call(i, op, args):
    p.stdin.write((json.dumps({"id": i, "op": op, "args": args}) + "\n").encode())
    line = p.stdout.readline()
    m = json.loads(line)
    assert m["id"] == i and "ok" in m, m
    return m["ok"]

h = call(0, "db.open", {"path": "bench.db", "mode": "ro"})["h"]
for i in range(1, n + 1):
    if op == "ping":
        call(i, "ping", None)
    else:
        call(i, "leads.page", {"h": h, "query": {"sort": "name"}, "limit": 50})
p.stdin.close()
print("exit", p.wait(), file=sys.stderr)
