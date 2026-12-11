#!/usr/bin/env python3
"""leads.page latency straight against rustsale-rul-worker (no NSH), RS v4 #157.

Modes:
  pipe  one worker, N requests in flight (the worker answers them in order)
  pool  N workers, one request in flight each (one shared DB file)
Prints one JSON line per concurrency level. Usage:
  worker_bench.py <worker> <workdir> [--samples 2000] [--mode pipe|pool]
"""
import argparse, json, os, selectors, subprocess, sys, time

PAGE = {"query": {"sort": "name"}, "limit": 50}


class Worker:
    def __init__(self, exe, cwd):
        self.p = subprocess.Popen([exe], cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
        self.buf = b""
        self.next = 1

    def send(self, op, args):
        i = self.next
        self.next += 1
        self.p.stdin.write((json.dumps({"id": i, "op": op, "args": args}) + "\n").encode())
        return i

    def lines(self):
        chunk = os.read(self.p.stdout.fileno(), 1 << 20)
        if not chunk:
            raise RuntimeError("worker closed stdout")
        self.buf += chunk
        *done, self.buf = self.buf.split(b"\n")
        return [json.loads(l) for l in done if l]

    def heads(self):
        """Replies as (id, ok?) without decoding the body (keeps Python's JSON cost out of the timing)."""
        chunk = os.read(self.p.stdout.fileno(), 1 << 20)
        if not chunk:
            raise RuntimeError("worker closed stdout")
        self.buf += chunk
        *done, self.buf = self.buf.split(b"\n")
        out = []
        for l in done:
            comma = l.index(b",")
            out.append((int(l[6:comma]), l[comma + 1:comma + 5] == b'"ok"'))
        return out

    def call(self, op, args):
        i = self.send(op, args)
        while True:
            for m in self.lines():
                if m["id"] == i:
                    if "err" in m:
                        raise RuntimeError(m["err"])
                    return m["ok"]

    def close(self):
        self.p.stdin.close()
        return self.p.wait(5)


def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, max(0, -(-p * len(xs) // 100) - 1))]


def seed(w, h, n):
    for i in range(n):
        w.call("leads.create", {"h": h, "name": f"Khách hàng {i:04}", "company": f"Công ty {i % 17}",
                                "status": "New", "value": 10.5, "owner": "Lan", "email": "a@b.vn",
                                "phone": "0900000001"})


def run_pipe(w, h, conc, samples):
    lat, sent_at, issued = [], {}, 0
    t0 = time.perf_counter()
    while issued < conc:
        sent_at[w.send("leads.page", {"h": h, **PAGE})] = time.perf_counter()
        issued += 1
    while len(lat) < samples:
        for i, ok in w.heads():
            assert ok, i
            lat.append(time.perf_counter() - sent_at.pop(i))
            if issued < samples:
                sent_at[w.send("leads.page", {"h": h, **PAGE})] = time.perf_counter()
                issued += 1
    return lat, time.perf_counter() - t0


def run_pool(ws, hs, samples):
    sel = selectors.DefaultSelector()
    lat, sent_at, issued = [], {}, 0
    t0 = time.perf_counter()
    for k, w in enumerate(ws):
        sel.register(w.p.stdout, selectors.EVENT_READ, k)
        sent_at[(k, w.send("leads.page", {"h": hs[k], **PAGE}))] = time.perf_counter()
        issued += 1
    while len(lat) < samples:
        for key, _ in sel.select():
            k = key.data
            for i, ok in ws[k].heads():
                assert ok, i
                lat.append(time.perf_counter() - sent_at.pop((k, i)))
                if issued < samples:
                    sent_at[(k, ws[k].send("leads.page", {"h": hs[k], **PAGE}))] = time.perf_counter()
                    issued += 1
    return lat, time.perf_counter() - t0


def rss(pid):
    out = {}
    with open(f"/proc/{pid}/status") as f:
        for line in f:
            if line.startswith(("VmRSS", "VmHWM")):
                k, v = line.split(":")
                out[k] = int(v.split()[0])
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("worker")
    ap.add_argument("workdir")
    ap.add_argument("--samples", type=int, default=2000)
    ap.add_argument("--mode", choices=["pipe", "pool"], default="pipe")
    a = ap.parse_args()
    os.makedirs(a.workdir, exist_ok=True)
    db = os.path.join(a.workdir, "bench.db")
    for suffix in ("", "-wal", "-shm"):
        if os.path.exists(db + suffix):
            os.remove(db + suffix)
    w0 = Worker(a.worker, a.workdir)
    w0.call("ping", None)
    rss_idle = rss(w0.p.pid)
    h = w0.call("db.open", {"path": "bench.db", "mode": "rw"})["h"]
    seed(w0, h, 400)
    for _ in range(200):
        w0.call("leads.page", {"h": h, **PAGE})
    page_bytes = len(json.dumps(w0.call("leads.page", {"h": h, **PAGE}), ensure_ascii=False).encode())
    print(json.dumps({"rss_idle_kb": rss_idle, "page_reply_bytes": page_bytes}))
    for conc in (1, 4, 8, 16):
        if a.mode == "pipe":
            lat, wall = run_pipe(w0, h, conc, a.samples)
            mem = rss(w0.p.pid)
        else:
            ws = [w0] + [Worker(a.worker, a.workdir) for _ in range(conc - 1)]
            hs = [h] + [w.call("db.open", {"path": "bench.db", "mode": "ro"})["h"] for w in ws[1:]]
            lat, wall = run_pool(ws, hs, a.samples)
            mem = rss(ws[-1].p.pid)
            for w in ws[1:]:
                w.close()
        print(json.dumps({"mode": a.mode, "conc": conc, "n": len(lat),
                          "p50_ms": round(pct(lat, 50) * 1e3, 3), "p99_ms": round(pct(lat, 99) * 1e3, 3),
                          "rps": round(len(lat) / wall), "rss_kb": mem}))
    print(json.dumps({"exit": w0.close()}))


if __name__ == "__main__":
    sys.exit(main())
