# RS-V4 #182 (P2-8) — Engine sidecar: packaging proposal

Status: **draft proposal** (Teemee, CI and packaging); revised 13/12/2026 after Toro's review (B1-B5, #281 B1-B2/N1-N4, and #182 event-name lock). Rebased on `v4/main` after #161 / #195 (worker packaging, #188) merged.
The implementation of the engine functions belongs to Toro; this page fixes **how the sidecar is built,
shipped, verified and started**, so that Toro's crate drops into a ready lane.
Plan: `phase2-tsx-migration-plan.md` D1, D2, D4, §3 (ENG-ZALO 11, ENG-WA 5, ENG-MAIL 2, ENG-SCRAPER 8, xlsx import, `Util.hardwareId`).

## 1. Decision: one separate Rust binary `rustsale-engine`

| Question | Proposal | Why |
|---|---|---|
| One sidecar or one per engine? | **One** `rustsale-engine` process with an op prefix (`zalo.*`, `wa.*`, `mail.*`, `scraper.*`, `import.xlsx.*`, `util.hardwareId`) | Same dependency tree (`rustsale-core` v3, `zca-rs`); five binaries would link the 138k-line core five times. Scraper needs a browser runtime that Zalo does not; that is a *runtime resource* (`cloak-runtime`, already packaged), not a reason for a second binary. |
| Same binary as the worker? | **No.** Worker stays Rust-free (Rul AOT, ~0.2 MB, 0.5 s build). Engine is cargo-built (several MB, minutes) | Keeps the `app` job Rust-free (#189) and the worker build instant. |
| Protocol | Same NDJSON framing as `WORKER_PROTOCOL.md` §1-§4 (ids, `ok`/`err`, negative codes), **plus unsolicited event lines** `{"event":"zalo-qr-code","data":{...}}` (no `id`; already allowed by §2 "events", extended in P2-8). **Unlike the worker, engine replies are out-of-order**, matched by `id` (client ops use non-negative integers; `sup-*` is reserved for supervisor pings). `ping` **must** be answered on an independent reader/control path, never blocked behind slow ops (SMTP, Zalo login, scraper, DB migration) | One TSX client for both processes; long ops never starve health pings or small ops. |
| Long-lived? | **Yes, one process per app run**, not a pool: engines hold sessions (Zalo login, SMTP connection, scraper jobs). Lifecycle is **Option A** (decided 12/12/2026, §5): the app spawns it and supervises it (`app/engine/`, PR #281): readiness = first `pong` within `startupTimeoutMs` (default 30 s), health ping after 10 s of stdout silence (3 s timeout; any stdout line proves liveness and resets the quiet timer), bounded restart (backoff 200 ms / 1 s / 5 s, at most 5 consecutive failures, counter cleared after 60 s healthy, then `dead`), `stop()` enters `stopping`, closes stdin (dedicated stdin reader thread must exit 0 on EOF even while a slow op runs, cleaning up any spawned children such as `cloak-runtime`), kills after 2 s, hard-caps at 4 s. A respawn re-runs `Host.start` for each engine | Pool semantics (stateless, N processes) do not fit sessions; separate startup timeout and independent ping/EOF threads prevent false kills and orphans. |
| Single instance | The engine takes an **exclusive, non-blocking lock `engine.lock` in the data dir** at startup (it uses `rustsale-core`'s existing `instance_lock`) and exits with a dedicated code (**75**, "data dir busy") on contention. Two engines on one data dir would open two Zalo/WhatsApp sessions for the same account. The supervisor treats exit code 75 (`fatalExitCodes: [75]`) as `dead` immediately (no restart loop) | Applies to Option A and to `--serve` later. |
| Where state lives | Data dir: the engine's cwd **and** `--data-dir <path>`; it also reads `RUSTSALE_DATA_DIR` as a fallback for the future `--serve` unit (NSH `process.spawn` has no `env` option, §5). A path is not a secret. **Secrets:** see "Secrets today" below. The engine reads them from the SecretStore only; they are **never** op arguments (TSX would hold them and they would land in logs and the 512 KiB request path) and never argv or env | Argv/env show up in `ps` and crash reports. |
| Headless (ARCHITECTURE §3b rules 1, 3, 4, PR #231) | The engine owns Zalo/WhatsApp/FB connections, inbound message handling, schedulers and campaigns. The UI is a client that attaches and detaches; **events are per connection and a reattaching client re-reads state from SQLite, not from a replay buffer**, so `--serve` later speaks the same protocol. Event names keep the **existing native kebab-case names** and snake_case payload keys (`zalo-qr-code`, `zalo-qr-scanned`, `zalo-qr-success`, `zalo-qr-error`, `whatsapp-qr-code`, `lead-import-progress`, `google-maps-scrape-job-event`, `conversation-invalidated`) so `subscribeCoreEvents` callers do not change; new engine-only events use the `engine-` kebab prefix (e.g. `engine-lag`). Channel QR login is `{"event":"zalo-qr-code","data":{"qr_raw":"<raw QR content string>",...}}` (same for `whatsapp-qr-code`): **no base64 image crosses the boundary** (ARCHITECTURE §3a rule 1, §3b rule 4), the client draws the QR. Today Zalo/WhatsApp QR emit PNG base64 from native (`native/src/qr.rs`); the engine must emit `qr_raw` instead. | **Known gap with Option A:** the engine dies with the app, so §3b rule 1 ("with the UI closed, connections stay alive") is **not met on desktop until `--serve` ships**. It is listed in the ARCHITECTURE gap table (row 1, "#182 follow-up: `--serve`"); the ticket is to be opened when #182 closes. |

### Secrets today (what the engine reads from where)

| Secret | Where it is now | Status |
|---|---|---|
| Facebook vault master key (`facebook_vault_key`) | SecretStore | Moved by #229 / PR #279. The **only** thing #229 moved. |
| Zalo session cookies | SQLite `zalo_sessions.cookies_json` | Not moved. Next task (with #230, channel and license sessions). |
| SMTP passwords | SQLite `smtp_servers.password` (`crates/rustsale-core/src/db.rs`) | Not moved. Next task. |
| WhatsApp session | SQLite via `whatsapp-rust-sqlite-storage` (the vendored store) | Not moved. Next task. |
| License session | TSX `Storage` | #230. |

Until the next-task tickets land, the engine reads the cookies and SMTP passwords from SQLite in the data dir exactly as v3 does; this page does **not** claim they are in the SecretStore. Moving them is a follow-up, not part of #182.

Which backend the engine uses: the app forwards `--secret-store <keyring|env|file>` and `--secrets-dir <path>` on argv (a backend name and a path are not secrets), plus the data dir as above. The app **never** sets `RUSTSALE_SECRET_*` in the child's environment (it cannot: no `env` option); the `env` backend is only for container deployments where the operator set them.

## 2. Build lane (CI)

- Crate: `crates/rustsale-engine` (new, workspace member), `[[bin]] name = "rustsale-engine"`, depends on `rustsale-core` (it has one feature, `test-support`; there is nothing to switch off today, so **the engine links the whole core** until the feature split in §5 is done; the cold budget below is on that basis). Add `crates/rustsale-engine` to `members` in the root `Cargo.toml` (members today: `crates/rustsale-core`, `rul-core/tests/parity`, `rul-core/conversations`, `rul-core/harness`). The root has no `[workspace.lints]`, so the crate carries its own `[lints.clippy] unwrap_used = "deny"`, `expect_used = "deny"`, `panic = "deny"`. The root `[profile.release]` has `panic = "abort"`: one panic in any op kills **every** channel session in the engine (the worker is per request, the engine is not). That is why these lints are mandatory, and why nothing may rely on `catch_unwind`. Do not change the profile for the engine.
- New job `engine` in `nsh-v4-core.yml` (path-filtered to the engine and its dependencies) or in a new `nsh-v4-engine.yml`; **not** in `nsh-v4-app-no-rust.yml`, whose name and gate (`gate=false` while `app/nsh.json` still has `"rust"`) are about "no Rust" and could skip a cargo build:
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

- `scripts/v4/package-engine.sh OUT_DIR ENGINE_BINARY_DIR` copies the cargo outputs, hashes them, regenerates `SHA256SUMS` from the whole tree and merges `components` into `manifest.json` (`package-rul-worker.sh` also rebuilds `SHA256SUMS` from the whole tree, so whichever runs last yields a complete file; the CI job runs the worker first, then the engine; it does not build; the CI job and the local `heavy-job` build, so there is one place that compiles).
- `scripts/v4/verify-engine.sh`: `sha256sum -c`, manifest vs files, then on a matching host spawn `rustsale-engine`, send `ping`, expect `pong`, send `util.hardwareId`, close stdin, expect exit 0. A modified binary must fail (tested like #188).
- Startup check in the app (same contract as the worker, §"How the app finds the worker"): verify sha256 and size against the manifest before the first spawn, hard error on mismatch, no `PATH` fallback in release builds. `nsh.json` grants `capabilities.process.execute` for the engine path form too.
- `cloak-runtime` (scraper browser) is **not** inside the engine binary. It keeps its own lane (`packaging/linux/build-sidecar.sh`, `assert-portable-sidecar.ts`, `test-sidecar-gate.sh`), and the engine receives its path through an op argument (`scraper.start { runtimeDir }`) that must be inside the app resource dir. Today's `sidecar` job stays unchanged.
- Linux: the engine is staged by `packaging/linux` next to the worker; the `.deb` smoke test (Actions, #196) additionally starts the engine and checks `ping`.
- **Signing / notarisation:** same blocker as the worker (Apple Developer ID and Windows Authenticode certificates are owner secrets). The engine makes it more visible because it opens network connections. Linux is not affected.

## 4. Hardware id regression test (D2)

`Util.hardwareId` must stay byte-identical (license). It is read-only and cached for the process lifetime (S4).

**The real risk:** `get_hardware_id()` (`crates/rustsale-core/src/commands.rs`) builds the id from `std::env::var("HOSTNAME"|"COMPUTERNAME")` and `USER|USERNAME`, with `unknown_host` / `unknown_user` as fallback. `HOSTNAME` is a shell variable that is usually **not exported**, so the id depends on how the process was started. NSH `process.spawn` gives a child only `PATH`, `HOME`, `LANG`/`LC_*`, `TMPDIR` and granted names (WORKER_PROTOCOL §1): an engine spawned by NSH can derive a **different license id** than the v3 app. A test that spawns the engine from a test process that inherits the environment would pass and miss exactly this.

Required:
1. **Source of hostname/user.** Either the spawn passes `HOSTNAME`/`COMPUTERNAME`/`USER`/`USERNAME` through (grant them in `capabilities.process.env`) with the values the v3 app saw, or the engine takes hostname and user from a non-env source with identical value. The choice is Toro's, but one of the two must be in the PR.
2. **Test A** (`crates/rustsale-engine/tests/hardware_id.rs`): spawn the engine **with the same environment NSH gives a child** and compare with `rustsale_core::commands::get_hardware_id()`; plus a variant with a scrubbed environment that must either match or **fail loudly** (never silently produce another id).
3. **Test B (golden):** first make the derivation a **pure function** `hardware_id(os, arch, hostname, user)` (small refactor in core, behaviour unchanged), then a golden table of fixed inputs -> `HWID-...`. The expected values are recorded from the v3 code at a **named commit SHA** written in the test file. (`v3-last` does not exist on the remote; tags there are `v0.1.x`, so the SHA is the anchor unless a tag is created first.)
4. CI runs A and B on linux-x86_64 on every PR, on the other platforms on `workflow_dispatch`.

## 5. What is not decided here (for Toro / Nakroth)

- Exact crate list for `rustsale-engine` and whether `rustsale-core` needs a feature split so the engine does not drag in the Rul/DB layers the worker now owns. This decides the cold build time.
- Events (Toro's proposal S1, adopted as the starting point): events are notifications, not the source of truth. Every inbound message is written to SQLite **before** its event is emitted, and the event carries ids/cursor only. Emission goes through a bounded channel (1024) drained by one stdout writer; listeners never block on it; when full, drop the oldest and emit `{"event":"engine-lag","data":{"dropped":N}}` so the UI re-syncs from SQLite. Events obey §3a (<= 1 MB line, no inline media, attachments by path) and keep native kebab-case names (`zalo-qr-code`, `whatsapp-qr-code`, `lead-import-progress`, `google-maps-scrape-job-event`, `conversation-invalidated`, etc.). To be written into `WORKER_PROTOCOL.md` with the transport.
- ~~Who owns the engine process when headless~~ **Decided 12/12/2026 (Nakroth): Option A first.** The app spawns `rustsale-engine` as a child process and talks NDJSON over stdio (same framing as the worker). `rustsale-engine --serve` (same NDJSON over a Unix socket in the data dir, mode 0600, for a systemd user unit) comes **later**, only when there is a real need to run with the UI closed. Consequences: (1) the engine dies with the app, so a UI-closed run is not covered until `--serve` exists; (2) NSH's `process.spawn` has no `env` option (a child gets only `PATH`, `HOME`, `LANG`/`LC_*`, `TMPDIR` and the names `capabilities.process.env` grants from the host) and runs in the app's data dir, so the data dir reaches the engine as `--data-dir <path>` **and** as its cwd; the engine also accepts `RUSTSALE_DATA_DIR` for the `--serve` unit, where there is a real environment. Spawn, health ping, bounded restart and clean shutdown: `app/engine/` (PR for #182, lifecycle). The transport (op dispatch, event lines, back-pressure) is Toro's and starts where `EngineSupervisor` hands over a line. (3) `--serve` on Windows: no Unix socket, so **named pipe, later** (and a job object so the engine dies with the app); the platform table in §2 covers the spawned-child mode only. When `--serve` is built: parent dir 0700, socket 0600, peer-uid check, refuse a world-writable data dir (S3).
- Whether xlsx import (D4) is its own op set or goes through `import.*` shared with CSV.

## 6. Not verified

No engine crate exists yet, so nothing in §2-§4 has been built. The CI run attached to the PR checks only that this docs-only change passes the existing gates.
