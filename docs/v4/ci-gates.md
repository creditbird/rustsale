# RustSale v4 CI Gates & Shared Local Build Cache

Workflow: [`.github/workflows/nsh-v3-gates.yml`](../../.github/workflows/nsh-v3-gates.yml) (shared across `v4/main`, `master`, and `feat/nsh-v3*`).
Related v3 background: [`docs/v3/ci-gates.md`](../v3/ci-gates.md).

> **Why v4 still compiles Rust today, and when it stops:** see §6. Short version: the `core`, `native` and `nsh` jobs compile Rust only because `app/nsh.json` still has `"rust": "../native"` and `crates/rustsale-core` is still the parity oracle. After #190 they run only on `master` / v3 branches.

## 1. Triggers & Path Filters

The workflow runs on:
- `pull_request` / `push` to `v4/main`, `master`, `feat/nsh-v3*`
- `workflow_dispatch` (always runs all gates, ignoring path filters)

The lightweight `changes` job classifies changed files via the GitHub API:
- **Docs-only PRs/pushes** (only markdown/text/diagram/image/schema files under `docs/`, `Reports/`, `README.md`, `AGENTS.md`, `CLAUDE.md`, `.github/*.md` — excluding `docs/superpowers/` which contains plan files read at runtime by `core` tests, executable scripts such as `docs/v4/ui-baseline/capture.sh`, and workflow YAML; renamed files are checked on both `filename` and `previous_filename`; pushes whose compare API response reaches the 300-file cap also fall back to running all gates): skip `core`, `native`, `nsh`, `buildcfg`, and `sidecar`. `gate summary` records the skipped state and passes.
- **No Rust input changed** (RS-V4 CI cut): a PR into `v4/main` or into a stacked `spike|feat|fix/rsv4-*` branch whose files are all Rust-free (`app/` sources except `app/nsh.json`, `*.rs`, `Cargo.*` and `.nsh/`; `rul-core/worker/`; `scripts/v4/build-config/`; docs except `docs/superpowers/`; root markdown; `nsh-v4-app-no-rust.yml`) skips `core`, `native` and `nsh`. No cargo and no rustc run. What still runs: `sidecar` here (bun only), `secret-guard` and `worker-rls` in `nsh-v4-core.yml`, and the parallel workflow [`nsh-v4-app-no-rust.yml`](../../.github/workflows/nsh-v4-app-no-rust.yml), whose `buildcfg` job (bun only, no gate condition) runs the build-config tests, the capabilities tests and check, and `check-env-reads.ts`. A path that is not on the Rust-free list counts as Rust (fail-safe), so a change to `native/`, `crates/`, `rul-core/src/`, `Cargo.*`, `vendor/`, `sidecars/`, `packaging/`, `scripts/` (other than build-config) or this workflow runs everything.
- **Always everything**: `push` (including every merge into `v4/main`, the safety net for the skipped TSX tests), PRs into `master` or `feat/nsh-v3*`, and `workflow_dispatch`. Automatic runs are guarded off for v4 refs (#248). Until #190, gates on v4: app gate = `nsh-v4-app-no-rust.yml`; Rust core = `nsh-v4-core.yml` (auto, path-filtered); app/ TSX tests + `native/` clippy/test = manual dispatch of `nsh-v3-gates.yml` on the v4 branch. Other heavy checks go through [`heavy-check.yml`](../../.github/workflows/heavy-check.yml).
- **Known gap until #190 lands**: with `"rust"` still in `app/nsh.json`, app-only PRs run the full `nsh` job (see above), so TSX tests do run before merge; `nsh-v4-app-no-rust.yml` becomes the real fast app gate once `"rust"` leaves `app/nsh.json`.
- **`app/` counts as Rust-free only while `app/nsh.json` (at the PR head) has no `"rust"` key.** While it still has `"rust": "../native"`, `nsh test` of `app/` builds Rust, so an app-only PR runs `core`/`native`/`nsh` like any Rust change and its TSX tests run before merge. The `changes` job reads the file with `gh api contents` at the head sha; if the read or parse fails it counts as Rust. `docs/`, `rul-core/worker/` and `scripts/v4/build-config/` stay Rust-free regardless.
- **Concurrency**: one run per branch (`github.head_ref`); manual dispatches are grouped apart so they never cancel a PR check.
- **Rust / workflow / script PRs**: run all gates, restoring the closest prior `.nsh-target` cache so only modified crates recompile.

## 2. Jobs

| Job | What it runs |
|---|---|
| `changes` | Detects `docs_only`, `run_nsh` and `rust` (does the diff touch Rust inputs) |
| `core` | `cargo fmt`, `cargo clippy -D warnings`, `cargo test` for `rustsale-core`, `rustsale-rul-conversations`, `rustsale-rul-harness`, plus release AOT benchmark (`aot_bench 1000`) |
| `native` | Verifies `nsh-core`/`nsh-base` pin (`=0.8.1`), builds `librustsale_core.so` via `.github/actions/rul-core`, runs `cargo fmt`, `cargo clippy -D warnings`, `cargo test` for `abi_bridge` (including `fault-fixtures`) and `nsh-app-rustsale` |
| `nsh` | Unified NSH gate: builds `librustsale_core.so` once, shares one `CARGO_TARGET_DIR` (`.nsh-target`) and one `.nsh/rust/Cargo.lock`, and runs `native` `nsh test -j 1` (no `RUSTSALE_DEMO`), `app` `nsh test -j 1` (`RUSTSALE_DEMO=1`), and `app` `nsh check` (`RUSTSALE_DEMO=1`) |
| `buildcfg` | `bun test scripts/v4/build-config`, the TSX env-read grep (`check-env-reads.ts`), and `ci-fail-on-secret.sh`: the packaging entry must exit non-zero, leave no generated module and not echo the key for an `sb_secret_` key and a `service_role` JWT (RS-V4 W0-cfg, [`build-config.md`](build-config.md)). `nsh` also runs the generator (dev profile) before `nsh test`/`nsh check` |
| `sidecar` | Builds portable `cloak-runtime` and runs the Linux package sidecar gate |
| `gate summary` | Prints the duration table and fails if any non-skipped gate failed |

## 3. Caching & Toolchain Architecture (Issue #156)

Previously, `app` (~43 min) and `native-tests` (~39 min) rebuilt `nsh-app-rustsale` and its headless runner 3x per job across 2 separate jobs, while 2.6 GB unstripped `native/target` caches evicted `nsh-Linux-v0.8.1` and Rust caches under GitHub's 10 GB repo limit.

How v4 keeps CI fast and cache-stable:

1. **Single pinned Rust toolchain (`.github/actions/rust-pinned`):** Installs `RUST_VERSION` (`1.98.1`), uninstalls any other preinstalled runner toolchains (such as `1.100.1` on `ubuntu-24.04`), and exports `RUSTUP_TOOLCHAIN=1.98.1`. Both `nsh` and `Swatinem/rust-cache` see one deterministic `rustc`.
2. **Unified `nsh` job & shared `CARGO_TARGET_DIR`:** `nsh` honours `CARGO_TARGET_DIR` (defaulting to `<app-dir>/target`, NOT `.nsh/target`). Setting `CARGO_TARGET_DIR=$GITHUB_WORKSPACE/.nsh-target` and syncing `native/.nsh/rust/Cargo.lock` -> `app/.nsh/rust/Cargo.lock` lets `native` and `app` share 100% of the ~400 compiled dependency crates; only the thin `nsh-app-rustsale` crate toggles `cfg(rustsale_demo)` between the two steps.
3. **Preserved `hack/Cargo.toml` across `nsh test` -> `nsh check`:** `nsh check` resets `app/.nsh/rust/hack/Cargo.toml` to an empty key, which otherwise triggers feature re-unification on `nsh test`. Running `nsh test` before `nsh check` and restoring `hack/Cargo.toml` after `nsh check` eliminates the duplicate rebuild.
4. **Compact, fast-linking builds (`lld` + stripped debuginfo + dev `-O0` for local core):**
   - CI sets `RUSTFLAGS="-C debuginfo=0 -C strip=debuginfo -C link-arg=-fuse-ld=lld"` across `core`, `native`, and `nsh`, shrinking caches by ~4x–6x so all branches stay well within GitHub's 10 GB cache limit (no more `nsh-Linux-v0.8.1` eviction).
   - `.cargo/config.toml` sets `[profile.dev.package.rustsale-core] opt-level = 0` and `[profile.dev.package.abi_bridge] opt-level = 0` so `nsh`'s generated `[profile.dev.package."*"] opt-level = 3` optimizes runtime crates (`quickjs-jit-sys`, `taffy`, `nsh-core`, `nsh-testing`) without spending ~10 min optimizing our own 178-file `rustsale-core` in dev/test builds. Release/`nsh package` builds use `[profile.release]`/`[profile.runner]` and are unaffected.
5. **SHA-256-verified mtime restoration (`scripts/v4/ci-rust-mtimes.py`):** The `nsh-build-v1-*` cache key hashes all Rust inputs (`crates/rustsale-core`, `crates/zca-rs`, `native/src`, `native/abi_bridge`, `native/Cargo.{toml,lock}`, `native/build*.rs`, `{native,app}/nsh.json`, `vendor/`, `.cargo/config.toml`). On restore, `ci-rust-mtimes.py restore` restores saved mtimes **only** for files whose SHA-256 matches byte-for-byte, keeping unchanged Rust crates 100% fresh after `actions/checkout` while guaranteeing any 1-byte Rust edit recompiles. On TSX-only PRs the primary key hits exactly, so no duplicate cache entry is uploaded.

## 4. Measured CI Durations

*(Updated from PR #156 verification runs on `v4/main`.)*

| Scenario | Run ID | `nsh` (`app` + `native`) | App / Native tests |
|---|---|---|---|
| Baseline before #156 (`v4/main`, separate jobs) | `48657017566` / `48677720219` | `43m` (`app`) + `39m` (`native-tests`) | 207–214 / 140–147 |
| Cold cache after #156 | *(pending measurement)* | *(pending)* | *(pending)* |
| Warm cache, TSX-only run #1 | *(pending measurement)* | *(pending)* | *(pending)* |
| Warm cache, TSX-only run #2 | *(pending measurement)* | *(pending)* | *(pending)* |

## 5. Local Dev Box: Shared `CARGO_TARGET_DIR` & `sccache` Across `wt-rsv4-*` Worktrees

On the shared dev machine, worktrees live under `/home/arch/Project/test/wt-rsv4-*` alongside `/home/arch/Project/test/RustSale_v4`.
To avoid recompiling the same crates across worktrees while queuing on `heavy-job`:

- **Automatic via `heavy-job`:** `/home/arch/.local/bin/heavy-job` detects any checkout whose `git-common-dir` is `/home/arch/Project/test/RustSale_v4/.git` (or `wt-rsv4-*`) and automatically exports:
  - `CARGO_TARGET_DIR=/home/arch/Project/test/.target-rustsale-v4` (if unset)
  - `RUSTC_WRAPPER=/home/arch/.local/bin/sccache` (when `sccache` is installed and `RUSTC_WRAPPER` is unset)
  - `SCCACHE_DIR=/home/arch/Project/test/.sccache-rustsale-v4` (`SCCACHE_CACHE_SIZE=20G`)
  - `CARGO_INCREMENTAL=0` (required for `sccache` cache hits)
- **Manual / portable helper (`scripts/v4/cargo-env.sh`):**
  ```bash
  source scripts/v4/cargo-env.sh            # export shared target dir + sccache into current shell
  scripts/v4/cargo-env.sh nsh test -j 1     # or run a single command with the shared env
  scripts/v4/cargo-env.sh --print           # inspect resolved variables
  ```
- Inspect cache stats anytime with `SCCACHE_DIR=/home/arch/Project/test/.sccache-rustsale-v4 sccache --show-stats`.

## 6. Removing Rust from the v4 CI (roadmap)

Target architecture: [`ARCHITECTURE.md`](ARCHITECTURE.md) (pure TSX app, Rul worker process, sidecars). The v4 app itself has no Rust. The jobs that compile Rust on `v4/main` today exist for two reasons only:

1. `app/nsh.json` still has `"rust": "../native"`, so any `nsh check` / `nsh test` of `app/` builds `native/` (37 `.rs` files) and, through it, `crates/rustsale-core` (178 `.rs` files, the v3 core). This was 43 min of the `app` job in run 48657017566; the Rul part took a few minutes.
2. `crates/rustsale-core` is the parity oracle for the waves (`RUL_PARITY`), so its own tests (`core`) still guard it while it is in use.

Neither is a v4 runtime dependency. The plan is:

| Stage | Trigger | `v4/main` (PRs and pushes) | `master` / `feat/nsh-v3*` |
| --- | --- | --- | --- |
| Now | — | `core`, `native`, `nsh` (Rust) on every push; PRs that touch no Rust input skip them (#219) | unchanged, full gates |
| After #190 merges | `"rust"` gone from `app/nsh.json`, `native/` deleted | `rul-core` verify + worker build (`rul` only), app TSX gate in [`nsh-v4-app-no-rust.yml`](../../.github/workflows/nsh-v4-app-no-rust.yml) from #219 (`nsh check` + `nsh test --target tui`, no cargo), `buildcfg`; `sidecar` only when `sidecars/` or `packaging/` change. The `native` and `nsh` (Rust) jobs are removed from the v4 trigger. | unchanged, full gates |
| Parity reached | `crates/rustsale-core` deleted from `v4/main` | `core` job removed from the v4 trigger; no cargo/rustc on `v4/main` outside the sidecar job | unchanged, full gates |

Rules that hold at every stage:

- The v3 gates (`nsh-v3-gates.yml` with `core`, `native`, `nsh`) keep running on `master` and `feat/nsh-v3*`; v3 is the shipping product until cutover.
- A sidecar is built in its own job and cached on its own key; it never moves back into the app job (plan decision D1).
- Heavy checks on demand go through `heavy-check.yml`, not by dispatching `nsh-v3-gates.yml` on a v4 branch. `heavy-check.yml` also runs `qa-full` on every push to `v4/main` that touches Rust inputs (`crates/`, `rul-core/`, `native/`, `Cargo.*`, `vendor/`), so main regressions are caught on main. No nightly cron yet: schedules only run from the default branch (`master`).
- `rls-regen.yml` marks `rls-regen / nsh-v4-core` and `rls-regen / nsh-v4-app-no-rust` `pending` on the tip SHA and dispatches `nsh-v4-core.yml` and `nsh-v4-app-no-rust.yml` from `v4/main` (because a `GITHUB_TOKEN` push triggers no PR events), then exits immediately instead of holding a runner in `gh run watch`. Runs started by hand (`workflow_dispatch`) do not appear in the PR's checks tab; each gate workflow's final `report-dispatch-status` job updates its commit status to `success`/`failure` with the run URL on completion.

Blockers of #190 are listed on the issue itself; the conditions are §3.2 of [`phase2-tsx-migration-plan.md`](phase2-tsx-migration-plan.md).
