# RS-V4 #182 (P2-8) — Engine sidecar: packaging proposal

Status: **draft proposal** (Teemee, CI and packaging). Rebased on `v4/main` after #161 / #195 (worker packaging, #188) merged.
The implementation of the engine functions belongs to Toro; this page fixes **how the sidecar is built,
shipped, verified and started**, so that Toro's crate drops into a ready lane.
Plan: `phase2-tsx-migration-plan.md` D1, D2, D4, §3 (ENG-ZALO 11, ENG-WA 5, ENG-MAIL 2, ENG-SCRAPER 8, xlsx import, `Util.hardwareId`).

## 1. Decision: one separate Rust binary `rustsale-engine`

| Question | Proposal | Why |
|---|---|---|
| One sidecar or one per engine? | **One** `rustsale-engine` process with an op prefix (`zalo.*`, `wa.*`, `mail.*`, `scraper.*`, `import.xlsx.*`, `util.hardwareId`) | Same dependency tree (`rustsale-core` v3, `zca-rs`); five binaries would link the 138k-line core five times. Scraper needs a browser runtime that Zalo does not; that is a *runtime resource* (`cloak-runtime`, already packaged), not a reason for a second binary. |
| Same binary as the worker? | **No.** Worker stays Rust-free (Rul AOT, ~0.2 MB, 0.5 s build). Engine is cargo-built (several MB, minutes) | Keeps the `app` job Rust-free (#189) and the worker build instant. |
| Protocol | Same NDJSON framing as `WORKER_PROTOCOL.md` §1-§4 (ids, `ok`/`err`, negative codes), **plus unsolicited event lines** `{"event":"zalo.message","data":{...}}` (already allowed by §2 "events", extended in P2-8) | One TSX client for both processes. |
| Long-lived? | **Yes, one process per app run**, not a pool: engines hold sessions (Zalo login, SMTP connection, scraper jobs). Respawn policy as worker §5, but a respawn re-runs `Host.start` for each engine | Pool semantics (stateless, N processes) do not fit sessions. |
| Where state lives | Data dir: cwd **and** `RUSTSALE_DATA_DIR` (a path is not a secret; same containment rules as worker §1). Secrets (Zalo cookies, SMTP passwords) come from the SecretStore (#229) or are passed per call; **never** secret values via argv or env | Argv/env show up in `ps` and crash reports. |
| Headless (ARCHITECTURE §3b rules 1, 3, 4, PR #231) | The engine owns Zalo/WhatsApp/FB connections, inbound message handling, schedulers and campaigns, so they keep running with the UI closed. The UI is a client that attaches and detaches. Channel QR login is emitted as an event `{"event":"zalo.qr","data":{"png_b64":...,"expires_at":...}}` (same for `wa.qr`) so a remote UI can render it | Matches the #182 requirement comment. Consequence for lifecycle: with a headless app the engine is started by the app **or** as a service (systemd user unit in the `.deb`), so respawn/ownership is decided in §5. |

## 2. Build lane (CI)

- Crate: `crates/rustsale-engine` (new, workspace member), `[[bin]] name = "rustsale-engine"`, depends on `rustsale-core` with default features **off**, plus only what the 26 functions need. No `unwrap`/`expect` in production paths (workspace lint `clippy::unwrap_used`, `expect_used` = deny for this crate).
- New job `engine` in `nsh-v4-app-no-rust.yml` (parallel to `worker` and `app`; **not** inside `app`):
  1. `cargo build --release -p rustsale-engine --locked` with the pinned toolchain (`.github/actions/rust-pinned`) and `RUSTFLAGS="-C debuginfo=0 -C strip=debuginfo -C link-arg=-fuse-ld=lld"` (same as `ci-gates.md` §3.4).
  2. Cache key `engine-v1-<hash of Cargo.lock, crates/rustsale-core, crates/zca-rs, crates/rustsale-engine>` (same SHA-256 mtime restore as `nsh-build-v1`, `scripts/v4/ci-rust-mtimes.py`), so a TSX-only PR restores a warm cache and does not recompile.
  3. `scripts/v4/package-engine.sh` (see §3) then `scripts/v4/verify-engine.sh`.
  4. Upload artifact `rustsale-engine` (per platform).
- Target budget: cold ≤ 20 min, warm ≤ 3 min. Measured numbers go in `ci-app-no-rust.md` once the crate exists (not measured here).
- Platforms: **linux-x86_64 on every PR.** linux-aarch64, macos-aarch64, windows-x86_64 only on `workflow_dispatch` and release tags, on native runners (`ubuntu-24.04-arm`, `macos-14`, `windows-2022`). The worker can be cross-built by `rul`; a cargo engine with TLS/SQLite/browser deps should be built natively, not cross-compiled. Intel Mac stays uncovered (same open question as #188).

## 3. Package layout and integrity

The engine joins the **same manifest** as the worker (the #188 contract said "second entry under the same layout"):

```
worker/manifest.json            schema 1 -> add "engine" next to "name": entries keyed by component
worker/SHA256SUMS
worker/<os>-<arch>/rustsale-rul-worker[.exe]
worker/<os>-<arch>/rustsale-engine[.exe]
```

Manifest change (schema stays 1; consumers that only know the worker keep working because `platforms` is unchanged):

```json
{ "schema": 1, "name": "rustsale-rul-worker", "git_commit": "...",
  "platforms": { "linux-x86_64": { "file": "...", "size": 0, "sha256": "..." } },
  "components": { "rustsale-engine": { "platforms": { "linux-x86_64": { "file": "linux-x86_64/rustsale-engine", "size": 0, "sha256": "..." } } } } }
```

- `scripts/v4/package-engine.sh OUT_DIR ENGINE_BINARY_DIR` copies the cargo outputs, hashes them, extends `SHA256SUMS` and `manifest.json` (it does not build; the CI job and the local `heavy-job` build, so there is one place that compiles).
- `scripts/v4/verify-engine.sh`: `sha256sum -c`, manifest vs files, then on a matching host spawn `rustsale-engine`, send `ping`, expect `pong`, send `util.hardwareId`, close stdin, expect exit 0. A modified binary must fail (tested like #188).
- Startup check in the app (same contract as the worker, §"How the app finds the worker"): verify sha256 and size against the manifest before the first spawn, hard error on mismatch, no `PATH` fallback in release builds. `nsh.json` grants `capabilities.process.execute` for the engine path form too.
- `cloak-runtime` (scraper browser) is **not** inside the engine binary. It keeps its own lane (`packaging/linux/build-sidecar.sh`, `assert-portable-sidecar.ts`, `test-sidecar-gate.sh`), and the engine receives its path through an op argument (`scraper.start { runtimeDir }`) that must be inside the app resource dir. Today's `sidecar` job stays unchanged.
- Linux: the engine is staged by `packaging/linux` next to the worker; the `.deb` smoke test (Actions, #196) additionally starts the engine and checks `ping`.
- **Signing / notarisation:** same blocker as the worker (Apple Developer ID and Windows Authenticode certificates are owner secrets). The engine makes it more visible because it opens network connections. Linux is not affected.

## 4. Hardware id regression test (D2)

`Util.hardwareId` must stay byte-identical (license). Proposal for the test Toro writes and CI runs:

1. Test A (`crates/rustsale-engine/tests/hardware_id.rs`): spawn the engine, call `util.hardwareId`, compare `{hardware_id, hostname, os_info}` with `rustsale_core::commands::get_hardware_id()` called in the same test process. Same machine, same user, so it runs on any runner.
2. Test B (golden): a fixed-input unit test of the hashing function (OS, arch, hostname, user -> id) with the value recorded from the v3 binary at tag `v3-last`, so a change of derivation fails even when both sides move together.
3. CI runs A and B on linux-x86_64 on every PR, on the other platforms on `workflow_dispatch`.

## 5. What is not decided here (for Toro / Nakroth)

- Exact crate list for `rustsale-engine` and whether `rustsale-core` needs a feature split so the engine does not drag in the Rul/DB layers the worker now owns. This decides the cold build time.
- Event back-pressure: bounded channel and drop policy for `zalo.message` bursts (protocol extension in `WORKER_PROTOCOL.md`).
- ~~Who owns the engine process when headless~~ **Decided 12/12/2026 (Nakroth): Option A first.** The app spawns `rustsale-engine` as a child process and talks NDJSON over stdio (same framing as the worker). `rustsale-engine --serve` (same NDJSON over a Unix socket in the data dir, mode 0600, for a systemd user unit) comes **later**, only when there is a real need to run with the UI closed. Consequences: (1) the engine dies with the app, so a UI-closed run is not covered until `--serve` exists; (2) NSH's `process.spawn` has no `env` option (a child gets only `PATH`, `HOME`, `LANG`/`LC_*`, `TMPDIR` and the names `capabilities.process.env` grants from the host) and runs in the app's data dir, so the data dir reaches the engine as `--data-dir <path>` **and** as its cwd; the engine also accepts `RUSTSALE_DATA_DIR` for the `--serve` unit, where there is a real environment. Spawn, health ping, bounded restart and clean shutdown: `app/engine/` (PR for #182, lifecycle). The transport (op dispatch, event lines, back-pressure) is Toro's and starts where `EngineSupervisor` hands over a line.
- Whether xlsx import (D4) is its own op set or goes through `import.*` shared with CSV.

## 6. Not verified

No engine crate exists yet, so nothing in §2-§4 has been built. The CI run attached to the PR checks only that this docs-only change passes the existing gates.
