# P2-10 repro: `process.spawn` throws under the default (headless) `nsh test` (NSH 0.8.1)

```sh
cd spikes/rsv4-157/p2-10-repro
nsh test                 # P210 ["spawn-threw Error: process is available on desktop hosts"]
nsh test --target tui    # P210 ["spawn-ok echo=hi"]
```

Result (12/12/2026, NSH 0.8.1 98b97b1, Linux). Worker-backed app tests therefore run with `--target tui`.
