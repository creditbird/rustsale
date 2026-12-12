# P2-9 repro: `nsh test` killed with SIGKILL leaves the dev host and its children running (NSH 0.8.1)

Pure TSX, no `"rust"` key.

```sh
cd spikes/rsv4-157/p2-9-repro && ./run.sh
```

Result (12/12/2026, NSH 0.8.1 98b97b1, Linux): after `kill -9` of the `nsh test` runner, `nsh-tui-host` is re-parented to
PID 1 and keeps running with its children (`cat` on a stdin pipe, `sleep 300`).
Killing the host itself (SIGKILL) instead: `cat` exits at once (stdin EOF), but a child that does not read stdin
(`sleep 300`) is orphaned with PPID 1. A worker that blocks on stdin (ours) exits on EOF, so the only leak is the dev host.
Only tests/CI are affected; in a shipped app the host is the app.
