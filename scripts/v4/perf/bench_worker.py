#!/usr/bin/env python3
"""RS-V4 PERF-1 (#221): v4 side, worker ops over NDJSON stdio (no TSX client, so numbers are the
worker's own round trip; add ~5 ms for the TSX call, see docs/v4/spike-157-results.md).

    python3 bench_worker.py DATASET.db [--worker PATH] [--n 300]

Runs the ops that exist on the worker for the four PERF-1 measures and reports p50/p99 in ms:
  list   -> leads.page (first page, 50)        [conversation list op lands with #155/#172: add it to OPS]
  open   -> (conversation timeline op: not on the worker yet)
  search -> leads.page with query.search
  save   -> leads.update on an existing lead
  cold   -> process spawn until the first leads.page reply, on a fresh copy of the dataset
Prints one JSON object. Exit 1 when a measured op has p99 >= 50 ms.
"""
import argparse, json, os, shutil, statistics, subprocess, sys, tempfile, time

def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(round(p / 100 * (len(xs) - 1))))]

class W:
    def __init__(self, exe, cwd):
        self.p = subprocess.Popen([exe], cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
        self.n = 0
    def call(self, op, args):
        self.n += 1
        self.p.stdin.write((json.dumps({"id": self.n, "op": op, "args": args}) + "\n").encode())
        line = self.p.stdout.readline()
        r = json.loads(line)
        if "err" in r:
            raise RuntimeError(f"{op}: {r['err']}")
        return r["ok"]
    def close(self):
        self.p.stdin.close(); self.p.wait(timeout=10)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("db"); ap.add_argument("--worker", default=os.path.expanduser("~/.cache/rustsale-v4/worker/rustsale-rul-worker")); ap.add_argument("--n", type=int, default=300)
    a = ap.parse_args()
    man = json.load(open(a.db + ".manifest.json"))
    work = tempfile.mkdtemp(prefix="perf1-")
    try:
        shutil.copy(a.db, os.path.join(work, "p.db"))
        # First open adds search_key and backfills 10k rows: reported, not part of the p99.
        w = W(a.worker, work)
        t0 = time.perf_counter(); h = w.call("db.open", {"path": "p.db", "mode": "rw"})["h"]; first_open = (time.perf_counter() - t0) * 1000
        w.close()
        # Cold start: spawn -> db.open -> first page (already migrated file).
        colds = []
        for _ in range(10):
            t0 = time.perf_counter(); w = W(a.worker, work); h = w.call("db.open", {"path": "p.db", "mode": "rw"})["h"]
            w.call("leads.page", {"h": h, "query": {"sort": "name"}, "limit": 50}); colds.append((time.perf_counter() - t0) * 1000); w.close()
        w = W(a.worker, work); h = w.call("db.open", {"path": "p.db", "mode": "rw"})["h"]
        terms = [t["term"] for t in man["search_terms"]]
        ids = man["save_lead_ids"]
        def t(f):
            t0 = time.perf_counter(); f(); return (time.perf_counter() - t0) * 1000
        ops = {
            "list": lambda i: w.call("leads.page", {"h": h, "query": {"sort": "name"}, "limit": 50}),
            "search": lambda i: w.call("leads.page", {"h": h, "query": {"sort": "name", "search": terms[i % len(terms)]}, "limit": 50}),
            "save": lambda i: w.call("leads.update", {"h": h, "id": ids[i % len(ids)], "name": f"Khách {i}", "company": "Công ty X", "status": "Contacted", "value": 1.0 + i, "owner": "Lan", "email": f"x{i}@example.vn", "phone": f"0900{i:06d}"}),
        }
        res = {"dataset": {k: man[k] for k in ("conversations", "leads", "messages")}, "first_open_ms": round(first_open, 1),
               "cold_ms": {"p50": round(statistics.median(colds), 1), "max": round(max(colds), 1)}, "ops": {}}
        bad = False
        for name, f in ops.items():
            xs = [t(lambda i=i: f(i)) for i in range(a.n)]
            p99 = pct(xs, 99); bad |= p99 >= 50
            res["ops"][name] = {"p50": round(statistics.median(xs), 2), "p99": round(p99, 2), "n": a.n}
        w.close()
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 1 if bad else 0
    finally:
        shutil.rmtree(work, ignore_errors=True)

if __name__ == "__main__":
    sys.exit(main())
