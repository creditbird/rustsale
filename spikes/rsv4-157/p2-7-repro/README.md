# P2-7 repro: cost of one `process.spawn` round trip (NSH 0.8.1)

Pure TSX, no `"rust"` key. `cat` is the child: it echoes a line in microseconds, so the time measured is NSH's.

```sh
cd spikes/rsv4-157/p2-7-repro
nsh test --target tui        # headless nsh has no `process`; prints a line starting "P27 {json}"
```

Result (11/12/2026, NSH 0.8.1 98b97b1, Linux, TUI host): every reply arrives 5.07 ms after the request when the
request is sent right after the previous reply; the cost is the same for 1, 16 or 64 lines in one write.
Waiting d ms first gives 5.07 - d ms (sawtooth). Cause: `crates/nsh-core/src/runtime/process.rs` `read_pipe` sets the
pipe `O_NONBLOCK` and sleeps 5 ms on `WouldBlock`. See `docs/v4/spike-157-results.md` §2.2a.
