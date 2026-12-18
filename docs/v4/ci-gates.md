# RSale v4 CI Gates (100% Rust-Free)

RSale v4 runs completely **Rust-free** on GitHub Actions (`0` Cargo, `0` `rustc`, `0` tracked `.rs` files). All active workflows pin **NSH `v0.10.1`**, **Rul `v1.3.1`** (`.github/actions/rul-core`), and **Bun `1.3.11`**.

*(Historical v3 and transition CI docs are archived under [`docs/archive/v3/ci-gates.md`](../archive/v3/ci-gates.md).)*

---

## Active Workflows

| Workflow | Trigger | Purpose |
|---|---|---|
| [`.github/workflows/nsh-v4-app-no-rust.yml`](../../.github/workflows/nsh-v4-app-no-rust.yml) | PR / push to `master`, `v4/main` (`app/**`, `rul-core/**`, `scripts/v4/**`, `docs/v4/WORKER_PROTOCOL.md`) | Builds `rustsale-rul-worker` for 4 targets (`package-rul-worker.sh` + `verify-rul-worker.sh`), runs `nsh check` & headless `nsh test` in `app/`, conformance/lifecycle tests, `build-config` & `nsh-capabilities` checks, and `check-zero-new-rust.sh` |
| [`.github/workflows/nsh-v4-core.yml`](../../.github/workflows/nsh-v4-core.yml) | PR / push to `master`, `v4/main` (`rul-core/**`, `scripts/v4/**`, `packaging/**`, `app/stores/**`, any `*.rs`/`Cargo.*`) | Builds & verifies `rustsale-wa-worker` (`ldd` 0 GUI libs, `engine.info`, exit codes, `rul-core/wa/tests/`), verifies `rustsale_worker.rul` & all pure-Rul workers, runs CLI/backup/util tests on Ubuntu 24.04 (`libsqlite3 3.45.1`), runs `secret-guard`, **`zero-new-rust`**, and **`compact_rul_format`** |
| [`.github/workflows/build-deb.yml`](../../.github/workflows/build-deb.yml) | Manual / release dispatch (`--ref master -f ref=<branch>`) | Builds Linux desktop packages: Ubuntu 24.04 `.deb`, Debian 13 `.deb`, and Arch/CachyOS `.pkg.tar.zst` with clean-container install, `ldd`, and smoke verification |
| [`.github/workflows/heavy-check.yml`](../../.github/workflows/heavy-check.yml) | Manual dispatch (`task=qa-full\|parity-check-rul\|flaky-loop\|nsh-package`) | Heavy CI verification runs offloaded from local dev machines |
| [`.github/workflows/release.yml`](../../.github/workflows/release.yml) | Release tags / dispatch | Release preflight (`rustsale-wa-worker`, `rustsale-daemon`, `rustsale-rul-worker`, `rustsale-media-worker`, fail on silent test skips) |

## Policy Gates

1. **`zero-new-rust` (`scripts/v4/check-zero-new-rust.sh`):** Fails if any tracked `.rs`, `Cargo.toml`, or `Cargo.lock` file exists anywhere in the repository or is added in a PR.
2. **`compact_rul_format` (`scripts/v4/check-compact-rul.sh`):** Verifies all `70` tracked non-vendor `rul-core/**/*.rul` files (excluding `rul-core/vendor/stdlib/`) contain `0` canonical `node $name = ...` lines.
3. **Build-config & Capability Guards:** `bun test scripts/v4/build-config scripts/v4/nsh-capabilities` and `scripts/v4/build-config/ci-fail-on-secret.sh` enforce fail-closed Supabase validation and exact `app/nsh.json` capability allowlists.
4. **Headless Zero-GUI Gate:** `packaging/container/Containerfile.headless` and `nsh-v4-core.yml` verify via `dpkg`/`ldd` that headless binaries link zero `libgtk-4`, `libwebkit`, or `libX11`.
