# RS-V4 #188 / #189 — worker packaging and the Rust-free `app` job

Status: **draft**, stacked on #161 (spike #157). Plan: `phase2-tsx-migration-plan.md` §1.2, §3.2, §6.

## 1. Packaging the worker (#188, P2-4)

`scripts/v4/package-rul-worker.sh [OUT_DIR]` builds `rustsale-rul-worker` with the pinned `rul` CLI
only (no cargo) for four platforms and lays them out as one resource directory:

```
worker/manifest.json                          schema 1: protocol, git_commit, per-platform file/size/sha256
worker/SHA256SUMS                             `sha256sum -c` format
worker/linux-x86_64/rustsale-rul-worker
worker/linux-aarch64/rustsale-rul-worker
worker/macos-aarch64/rustsale-rul-worker
worker/windows-x86_64/rustsale-rul-worker.exe
```

`rul 1.2.0` targets: `x86_64`, `aarch64`, `aarch64-macos`, `x86_64-windows`. There is no macOS x86_64
target in rul 1.2.0, so Intel Macs are not covered (open question for Nakroth). All four build in about 0.5 s.
Measured sizes: 217,424 / 205,136 / 232,692 / 219,648 B.

`scripts/v4/verify-rul-worker.sh WORKER_DIR` runs `sha256sum -c`, compares `manifest.json` with the files,
and on a matching host spawns the worker, sends `ping`, expects `pong`, closes stdin and expects exit 0.
A modified binary makes it fail (tested).

### How the app finds the worker (contract for the TSX client, #166)

1. The app ships the directory above as a read-only resource named `worker/`.
2. At start the client reads `worker/manifest.json`, picks `platforms[<os>-<arch>]`, and checks the file's
   sha256 and size against the manifest **before the first spawn** (startup check). A mismatch is a hard
   error shown in the UI; the client must not fall back to a `PATH` lookup in release builds.
3. Then it spawns the file and treats the first `ping` → `pong` as readiness (`WORKER_PROTOCOL.md` §6).
4. Dev builds may set `RUSTSALE_WORKER_DIR` to a directory made by the script, or put the single
   `rustsale-rul-worker` from `build-rul-worker.sh` on `PATH`.

Assumptions about #166 (Elsu's pool API): the pool takes an absolute executable path (not a bare name) and
a `verify` hook that runs before each spawn including respawns. If the pool API differs, only item 2–3 of the
contract above changes. `nsh.json` must grant `capabilities.process.execute` for that path form; to confirm with the NSH docs when the pool lands.

### Not done in this PR

- **Signing / notarisation.** The issue says "check". macOS arm64 binaries are produced unsigned. A hardened-runtime
  signature (`codesign`, Developer ID) and notarisation need an Apple certificate, which is a secret only the owner can supply. Windows
  Authenticode needs a certificate too. Until then Gatekeeper and SmartScreen may block a downloaded worker when it is spawned by an
  app that is itself signed. This is a **blocker for macOS and Windows releases**, not for Linux (.deb). Cross-built macOS/Windows
  outputs were not run on real machines (only the Linux x86_64 binary was smoke-tested here).
- The engine sidecar (D1, P2-8) is not packaged yet; it will join `manifest.json` as a second entry under the same layout.
- Wiring the directory into the `.deb`/installer staging (`packaging/linux`) waits for the client (P2-1).

## 2. The `app` CI job without Rust (#189, P2-5)

`.github/workflows/nsh-v4-app-no-rust.yml` is **new and parallel**. It changes nothing in `nsh-v3-gates.yml`;
the old `core`, `native`, `nsh`, `sidecar`, `summary` gates stay. It is not in the `summary` job's `needs`.

| Job | Needs | What it does |
|---|---|---|
| `worker` | rul only | Build 4 platforms, `verify-rul-worker.sh`, upload artifact `rustsale-rul-worker` |
| `app` | rul + nsh only (no cargo, no `native/`, no `rustsale-core`) | `nsh check` + `nsh test --target tui` |
| `conformance` | rul + nsh only | Worker from the committed `rustsale_worker.rls`, `rul-core/worker/conformance/test.sh --lifecycle`: protocol, limits, #161 B1–B4 hardening (bad/closed/foreign handles, path confinement, NUL, line boundaries 1,000,000 / 1,000,001 / 1,048,575 / 1,048,576 B), child lifecycle. A real gate for the worker from #161 on. |
| sidecar | unchanged `sidecar` job | stays separate and cached (D1) |

### When does `app` become a real gate?

The job reads `app/nsh.json`:

- **Has `"rust"`** (today): runs the pure-TSX spike app `rul-core/worker/conformance` as a proof of shape. It gates nothing.
- **No `"rust"`**: runs `nsh check` and `nsh test --target tui` in `app/` itself.

Conditions to switch it on as required (= §3.2 of the plan): W1–W7 are cut over, no TSX file imports `rustsale/native`
(66 files and 19 functions at v4/main a073f15), `"rust": "../native"` is removed from `app/nsh.json`, the sidecar serves the 26 engine
functions. Then, in one PR: (1) add `app (rul + nsh only)` to the branch protection, (2) remove `native` and the native
`nsh test` step from `nsh-v3-gates.yml` and keep `core` only while `rustsale-core` has users, (3) drop `nsh` from `summary.needs`.
This PR does none of that.

### Verified on CI (run 48713543000, ubuntu-24.04)

- `worker` job 10 s: 4 platforms built, `SHA256SUMS` OK, manifest OK, ping smoke OK. The linux-x86_64 sha256 (334735ae…7004) equals the local build, so the build is reproducible.
- `app` job 54 s total (about 5 s for `nsh check` + `nsh test --target tui`: 6 passed, 0 failed). No `xvfb` was needed. No cargo, no `native/`.

### Not verified

The Rust-free job on the real `app/` (it still has `"rust"`; the job ran the spike app). `libgtk-4-dev` etc. may be removable from the `app` job; try after the cutover.
