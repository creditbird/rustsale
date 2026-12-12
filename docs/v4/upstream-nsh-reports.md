# Upstream NSH reports (P2-7, P2-9, P2-10) — RS #191

Status 12/12/2026: **filed** on `longbridge/nsh` (duplicate search re-run right before filing, no duplicate found):
P2-7 → https://github.com/longbridge/nsh/issues/5801, P2-9 → https://github.com/longbridge/nsh/issues/5802, P2-10 → https://github.com/longbridge/nsh/issues/5803.
Related but different, not duplicates: #330 (closed, browser-host `process`/`net` errors), #3923 (open, detached children on Windows).
The upstream issue texts carry self-contained generic repros (no RS paths); the in-repo repros below are the source.
All repros are pure TSX (no `"rust"`), NSH 0.8.1 (98b97b1), Linux, in `spikes/rsv4-157/`.

## P2-7 — `process.spawn`: every reply waits up to 5 ms because the pipe reader sleeps on `WouldBlock`

**Title:** process: a spawned child's stdout reply is delayed by the 5 ms sleep in `read_pipe`

`crates/nsh-core/src/runtime/process.rs`: `prepare_pipe` sets the child's pipes `O_NONBLOCK`, and `read_pipe` does
`thread::sleep(Duration::from_millis(5))` on `ErrorKind::WouldBlock`. A request written right after the previous reply
finds the reader asleep, so the reply waits for the next tick. With `cat` as child (cost ~0): 1 in flight, p50 5.07 ms,
p99 5.24 ms; 1, 16 or 64 lines in one write cost the same; waiting d ms before the request gives 5 − d ms (sawtooth).
Expected: a reply is delivered as soon as it is written. Suggested fix: block in `read` (the reader already has a thread)
or `poll`/`epoll` with a timeout so `stop` is still seen; do not sleep on `WouldBlock`.
Repro: `spikes/rsv4-157/p2-7-repro/` (`nsh test --target tui`, prints `P27 {json}`).

## P2-9 — `nsh test` killed with SIGKILL leaves `nsh-tui-host` and its children running

**Title:** test: SIGKILL of the `nsh test` runner orphans `nsh-tui-host` and the processes it spawned

After `kill -9 <nsh test pid>`, `nsh-tui-host` is re-parented to PID 1 and keeps running together with the children
the app started with `process.spawn` (`cat` on a stdin pipe, `sleep 300`). Killing the host instead: children that read
stdin exit on EOF, but one that does not (`sleep 300`) stays with PPID 1. Expected: the host exits when its runner dies
(for example `PR_SET_PDEATHSIG` on Linux, or a runner-liveness check on the dev-server socket), and children are killed
with the host (process group, or the same pdeathsig). Impact: leaked processes in CI when a job is cancelled.
Repro: `spikes/rsv4-157/p2-9-repro/run.sh`.

## P2-10 — `process` is not available under the default headless `nsh test`

**Title:** test: let the headless `nsh test` host run `process.spawn` (or document `--target tui` for it)

Headless: `process.spawn("cat", …)` throws `Error: process is available on desktop hosts`. Same app under
`nsh test --target tui` works. An app that talks to a child over stdio therefore cannot be tested with the default target.
Expected: either `process` works in the headless host (spawn is host-independent), or the docs say that `process`,
`fs` and other desktop-only APIs need `--target tui`. Related but different: closed #330 (browser host).
Repro: `spikes/rsv4-157/p2-10-repro/` (`nsh test` vs `nsh test --target tui`, prints `P210 [...]`).

## App-side mitigation (does not wait for NSH)

- P2-7: send independent calls together, at most 1–2 dependent round trips per action, batched ops.
- P2-9: CI cleanup step that kills leftover `nsh-tui-host` by PID from the job's own process group; the worker already exits on stdin EOF.
- P2-10: worker-backed tests run with `--target tui`.
