# RS v4 spike #157 — Rul worker over stdio: results

Issue: #157 (Epic #131) · Protocol: [`WORKER_PROTOCOL.md`](WORKER_PROTOCOL.md) · Code:
`rul-core/conversations/src/worker.rs`, `rul-core/worker/` · Date: 2026-12-11.

> **Note (PR #161 cleanup):** the measurement scripts (`bench/`, `Bench.test.ts`) are not on `v4/main`.
> They stay on the branch [`archive/rsv4-157-spike`](https://github.com/creditbird/rustsale/tree/archive/rsv4-157-spike/spikes/rsv4-157)
> (commit `668767b`). The spike app moved to `rul-core/worker/conformance/` (worker conformance tests);
> paths below that start with `spikes/rsv4-157/` refer to that archive branch.

**Verdict: go.** A pure-TSX NSH app (no `"rust"` in `nsh.json`) drives a Rul AOT worker over
NDJSON stdio correctly, and the measurements below support it:

- `nsh check` + `nsh test` take **≈ 5 s** (gate: < 60 s; the current app CI job takes 43 min).
- The worker builds in **0.06–0.13 s** with no cargo.
- The worker makes **0 mmap calls per request** (RLFX: 7 mmap + 7 munmap per call).
- Latency is comparable to RLFX at 1 in flight.
- A worker pool scales where in-process RLFX does not.

The cost is ≈ 3–5 ms of NSH/QuickJS overhead per call on the TSX side (§2.2).

## 1. What was built

| Piece | Where | Notes |
|---|---|---|
| Worker generator | `rul-core/conversations/src/worker.rs`, `bin/gen-worker.rs` | One module, `cap STDIO\|DIVERGE\|FFI`. It reuses the `conversations` normalizers and the `db`/`crm` entries (C exports off), adds a read loop, line splitting, id echo and op routing. `db.rls` and `conversations.rls` output is unchanged. |
| Generated module | `rul-core/src/rustsale_worker.rls` (1.1 MB, committed like `db.rls`) | `tests/rls_sync.rs::committed_worker_rls_matches_generator` pins it. |
| Build | `scripts/v4/build-rul-worker.sh [OUT_DIR]` | `rul link json_tape.rls rustsale_worker.rls` + `rul build` → `rustsale-rul-worker`, a 217,424 B ELF64 x86_64 file. 0.06–0.13 s. Output stays outside the repo. `RUL_TARGET` builds other targets (`.exe` on Windows). |
| Conformance app | `rul-core/worker/conformance/` (spike: `spikes/rsv4-157/worker-app/`) | Pure TSX: `worker.ts` (client), `scenarios.ts`, `App.tsx`, `Worker.test.ts`, `Lifecycle.test.ts`, `lifecycle.sh`, `test.sh`. |
| Manual tests | `rul-core/worker/hold/` (spike: `spikes/rsv4-157/manual-tests/`) | `Hold.test.ts` (used by `lifecycle.sh`), kept out of the default `nsh test`. `Bench.test.ts` (TSX end-to-end latency) is on the archive branch only. |
| Benchmarks | `spikes/rsv4-157/bench/` (archive branch only) | `run.sh`, `worker_bench.py` (pipe/pool), `rlfx_bench.c` (16 dlopen lanes, pthreads), `syscount.py` (ptrace syscall counter), `syscalls_per_call.py`. |

Reproduce (needs `rul` 1.2.0 and `nsh` 0.8.1):

```sh
rul-core/worker/conformance/test.sh --lifecycle  # build + nsh check + nsh test + lifecycle
# on the archive branch only:
spikes/rsv4-157/bench/run.sh 3 2000              # worker vs RLFX latency, RSS, syscalls
(cd spikes/rsv4-157/manual-tests && PATH=~/.cache/rustsale-v4/worker:$PATH nsh test Bench.test.ts --target tui)
```

## 2. Measurements

Machine: 8 cores, x86_64 Linux 7.3 (CachyOS). The machine was **shared and loaded**: load
average 5–18 from other build and QA jobs. Numbers vary by up to about 2× between rounds, so ranges
are given instead of single values. Workload: `leads.page {query:{sort:"name"}, limit:50}` over
400 seeded leads (reply ≈ 18–20 KB), 2,000 samples per row (Python) or 400 (TSX), after warmup.

### 2.1 Worker vs RLFX (no TSX in the loop)

P50 / P99 in ms, then throughput in requests per second. Two rounds per row.

| Path | 1 in flight | 4 | 8 | 16 |
|---|---|---|---|---|
| **RLFX** (`dlopen` `.so`, N threads, 1 lane each) | 0.83–1.81 / 1.40–2.90 · 579–1,143 rps | 5.5–5.7 / 11.2–14.7 · 642–689 | 11.7–12.4 / 22.7–23.9 · 620–660 | 26.0–28.7 / 41.3–44.4 · 560–602 |
| **Worker, 1 process** (N pipelined) | 0.99–2.00 / 1.84–3.05 · 513–926 | 3.3–7.3 / 7.2–9.4 · 573–1,115 | 8.2–14.4 / 14.2–20.8 · 574–929 | 15.6–21.4 / 24.6–35.2 · 692–976 |
| **Worker pool** (N processes × 1) | 1.03–1.16 / 1.92–2.29 · 762–884 | 1.2–3.0 / 2.3–9.6 · 1,118–3,071 | 2.4–7.2 / 5.3–18.1 · 1,028–2,964 | 5.2–8.6 / 10.2–21.2 · 1,716–2,978 |

Other ops on one worker (P50): `ping` 0.014 ms, `leads.get` 0.076 ms, `leads.page` limit 1
≈ 1.2 ms. Most of the cost of `leads.page` is inside the SQLite query and the JSON it builds, not
in the transport.

Reading:

- At **1 in flight** the worker matches RLFX within the noise. The pipe round trip is small next
  to the 50-row query.
- **RLFX does not scale with threads.** Throughput stays flat or falls from 1 to 16 threads
  (known: `rul-core-db.md` §5; every call mmaps and munmaps a scratch stack under the
  process-wide `mmap_lock`; rul-lang/rul#79, RS #153).
- **One worker** serialises requests, so it holds throughput flat as well, and its P99 is lower
  than RLFX at 4 to 16 in flight.
- **A pool of workers scales:** 1.8–5× the single-worker throughput at 16 in flight. There is no
  shared address space, so there is no `mmap_lock` contention, and each process has its own SQLite
  connection.

### 2.2 End to end from TSX (NSH 0.8.1, TUI dev host, one worker)

`manual-tests/Bench.test.ts`: `performance.now()` around `await w.call("leads.page", …)`, 400
samples per row, 3 runs.

| In flight | P50 ms | P99 ms | rps |
|---|---|---|---|
| 1 | 5.08–5.10 | 5.39–12.8 | 179–196 |
| 4 | 5.13–11.2 | 10.2–28.2 | 377–750 |
| 8 | 10.3–17.0 | 15.5–49.8 | 456–765 |
| 16 | 20.5–36.1 | 26.0–87.9 | 471–764 |

The P50 values cluster at multiples of about **5 ms** (5.1, 10.3, 20.5), and throughput tops out
near 760 rps. That points to the NSH host delivering child stdout lines to JS on a ~5 ms tick, or
to the ~20 KB-per-reply `JSON.parse` cost in QuickJS. The worker itself answers in about 1 ms.
This is the main cost of the stdio design. It is acceptable for CRM screens (one page load
≈ 5 ms), but Phase 2 should check it with the NSH team or `--fps` traces before streaming hot
paths (chat updates) through the worker. See issue P2-7.

### 2.2a Cause of the 5 ms: NSH reads child stdout with a 5 ms sleep (P2-7, measured 11/12/2026)

Minimal repro: [`p2-7-repro/`](../../spikes/rsv4-157/p2-7-repro/) (pure TSX, `cat` as the child, NSH 0.8.1 98b97b1,
`nsh test --target tui`). `cat` answers in microseconds, so all of the time is NSH's.

| Scenario | p50 ms | p99 ms |
|---|---|---|
| 1 request in flight, sent right after the previous reply (n=300) | 5.07 | 5.24 |
| 1 write of 1 line, wait for 1 reply | 5.08 | 5.33 |
| 1 write of 16 lines, wait for 16 replies | 5.08 | 5.35 |
| 1 write of 64 lines, wait for 64 replies | 5.09 | 5.41 |
| 16 separate writes, wait for 16 replies | 5.08 | 5.27 |
| wait 0 / 1 / 2 / 3 / 4 ms after the previous reply, then 1 request | 5.07 / 3.99 / 2.99 / 1.98 / 0.99 | max 5.22 |
| wait 6 ms | 4.04 | 4.22 |

Latency is `5 - wait` (a sawtooth with a 5 ms period): the reply waits for the next tick of a 5 ms timer, not for
the child. In `longbridge/nsh` `crates/nsh-core/src/runtime/process.rs`, `prepare_pipe` sets the child's pipes
`O_NONBLOCK`, and `read_pipe` answers `ErrorKind::WouldBlock` with `thread::sleep(Duration::from_millis(5))`. A
request sent right after the previous reply always finds the reader asleep. (The writer side uses
`recv_timeout(5 ms)`, which returns as soon as a message arrives, so it adds nothing.)

What it means for the app:

- The cost is per **wait for a reply**, not per request: 16 requests in flight (one write or 16) cost the same
  ~5 ms as one. So independent calls go out together (`Promise.all`) and a screen should have at most one or two
  **dependent** round trips (3 awaits in a row = ~15 ms; the 50 ms p99 gate allows about 8, none to spare for work).
- Batched ops (ARCHITECTURE.md §3a rule 3) are still right: they cut worker work and reply count, and one batch is
  one wait. A batch op does not need a faster channel; a loop of awaited calls does.
- Upstream fix (NSH): block in `read` (the reader already has its own thread) or `poll`/`epoll` with a timeout so
  `stop` is still checked; do not sleep on `WouldBlock`. Reported on #191 (P2-7).

### 2.3 Memory (RSS from `/proc`)

| Process | RSS | Peak (`VmHWM`) |
|---|---|---|
| Worker, idle after `ping` | 0.26–0.47 MB | — |
| Worker after seeding 400 leads + 2,000 pages | ≈ 5.4 MB | 7.5 MB |
| RLFX harness (16 lib copies loaded, same work) | 14.8 MB | 19.5 MB |

A pool of 4 workers costs about 22 MB. The worker binary is 217 KB.

### 2.4 Syscalls per call (`strace -c` replacement)

`strace` and `perf` are not installed on the spike machine, and there is no sudo. `bench/syscount.py`
is a small ptrace-based `strace -c -f`: it follows clones and counts syscall entries per number.
Each count is the delta between a run with 1,000 `leads.page` calls and a run with 0, divided by
1,000.

| Syscall | Worker | RLFX |
|---|---|---|
| `mmap` | **0** (30 vs 29: +1 is `db.open`) | **+7.0** |
| `munmap` | 0 | +7.0 |
| `mremap` | 0 | +1.0 |
| `mprotect` | 0 | +1.02 |
| `fcntl` (SQLite locks) | 4.02 | 4 |
| `read` / `write` (pipe) | 1 / 1 | — |
| `pread64` | 0.3 | similar |
| `brk` | 0.05 | — |
| **Total per call** | **≈ 6.4** | **≈ 20** |

The worker sets up its regions once at start and reuses them, so **no request maps memory**. This
confirms that the per-call mmap cost lives in the RLFX landing pad, not in the Rul code.

### 2.5 Test and build time (gate: `nsh check` + `nsh test` < 60 s)

`conformance/test.sh` (fresh `.nsh/`):

| Step | Time |
|---|---|
| Build worker (`rul link` + `rul build`, no cargo) | 127 ms |
| `nsh check` | 464 ms |
| `nsh test --target tui` (6 tests: Worker ×5, Lifecycle ×1) | 4.3–5.9 s |
| **check + test** | **≈ 5.0 s** |

The first `--target tui` run on a machine also installs the TUI component once (≈ 60 s). CI
should cache it. The same app's current CI job takes 43 min (`native` 40 min).

## 3. Checks

| Check | Result | Evidence |
|---|---|---|
| `ping`, `conv.normalize`, `leads.page`, `util.lower` round trip | ✅ | `Worker.test.ts` smoke |
| Application error comes back as `err` string | ✅ `APP_ERROR: Database query error: Query returned no rows` (`leads.get` of a missing id) | smoke |
| Unknown op | ✅ `-104`, worker stays up | smoke |
| 16 concurrent calls multiplexed by id | ✅ reply *i* has *i* items (`limit: i`), so every reply reached its own caller | `concurrent` |
| Malformed lines (not JSON; `id: [1]`; `op: 42`) | ✅ `-100` (`id:null`), `-107` (`id:null`), `-100` (`id:7`); the same pid then answers `ping` | `malformed` |
| Worker crash with 16 pending | ✅ 16 rejected `WORKER_EXITED`, 0 resolved; restarted, `ping` OK | `crash` |
| Request of 500 KB | ✅ OK | `limits` |
| Request > 512 KiB | ✅ refused by the client (`REQUEST_TOO_LARGE`); a raw 900 KiB line gets `-100` | `limits` |
| Line > 1 MiB (3 × 512 KiB writes) | ✅ `-106`, then the worker resyncs at the next `\n` | `limits` |
| One stdin write of 1.2 MiB | NSH refuses it: `ERR_NSH_QUOTA_EXCEEDED`; the worker is unaffected | `limits` |
| App exits normally | ✅ the worker is gone | `lifecycle.sh` case 1 |
| App killed (SIGKILL `nsh test` + its dev host) | ✅ the worker gets EOF and is gone at once | `lifecycle.sh` case 2 |
| SIGKILL of only the `nsh test` runner | ⚠️ the dev host `nsh-tui-host` is orphaned (ppid 1) and keeps running, so its worker lives on until the host is killed. This is NSH dev-tooling behaviour, not the worker's. In a shipped app the host *is* the app. | manual |

**Is paging needed?** Yes, for anything that can exceed **512 KiB per request**. The parser and
NSH's 1 MiB pending-stdin quota both cap it. Replies are capped at 1,000,000 B (`-102`); a
50-row lead page is about 20 KB. Lists must page (`leads.page` already does). Media, AI context
and imports must pass a file path under the data dir, not the bytes.

## 4. Rul defects

None new. The worker relies on known behaviour only: the RLFX per-call mmap (rul-lang/rul#79,
RS #153) is avoided by design, and `json_tape` has a 512 KiB parse cap (a documented limit, not
a bug).

## 5. Phase 2 issue list (proposed)

| # | Issue | Why / scope |
|---|---|---|
| P2-1 | **Worker pool + routing in the TSX client** | N workers (default 4). Reads go round-robin or least-pending. Writes go to one writer worker. Reopen db handles after a restart. Backpressure when `STDIN_FULL`. |
| P2-2 | **Port the 19 `rustsale/native` imports (66 TSX files) to worker ops** | Op-by-op parity against `rustsale-core`, as in Phase 1. `RulCore.*` calls go through the worker client. Then delete `"rust"` from `app/nsh.json`. |
| P2-3 | **Large payloads by file path / paging** | Media, AI and import ops take paths under the data dir. Cursors for every list op. The client keeps the 512 KiB guard. |
| P2-4 | **Package the worker binary with the app** | Build per platform with `RUL_TARGET` (`x86_64`, `aarch64`, `aarch64-macos`, `x86_64-windows`). Place it next to the app binary and set `process.execute` / PATH resolution in release builds. Check the signing and notarisation impact on macOS and Windows. |
| P2-5 | **CI without Rust for the app** | `app` job: `build-rul-worker.sh` + `nsh check` + `nsh test --target tui` (≈ 5 s plus a cached TUI component). The Rust crate jobs stay only for `rul-core/conversations` (generator) until Phase 3. |
| P2-6 | **Idempotency for writes across worker restarts** | A call rejected with `WORKER_EXITED` may have committed. Add idempotency keys to `leads.create` and similar ops. |
| P2-7 | **TSX-side per-call overhead (≈ 5 ms tick)** | Profile NSH process stdout delivery and `JSON.parse` of 20 KB replies (`--fps`, `--trace`). Ask NSH about the delivery interval. Consider smaller page payloads. |
| P2-8 | **Background network engine as long-lived worker ops** | Zalo, FB, campaigns and scraper: decide between streaming events over the same NDJSON (unsolicited `{"event":…}` lines, no `id`) and a separate worker per engine. Extend `WORKER_PROTOCOL.md` with it. |
| P2-9 | **Dev-host orphan on runner SIGKILL** | Report to NSH: `nsh test` killed with SIGKILL leaves `nsh-tui-host` and its children running. This only affects tests and CI; add a CI cleanup step meanwhile. |
| P2-10 | **Run the worker from a non-TUI host in tests** | The headless `nsh test` has no `process`. Ask NSH for process support in the headless runner, or keep `--target tui`. |
