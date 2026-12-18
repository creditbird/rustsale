# Worker Packaging & Rust-Free `app/` CI Gate (`nsh-v4-app-no-rust.yml`)

Status: **live on `master` & `v4/main`** — `app/nsh.json` has **no `"rust"` key**, `native/` is retired, and every `app/` check runs with **NSH `v0.10.1`** and **Rul `v1.3.1`** only (`0` Cargo, `0` `rustc`).

*(Historical migration plan archived at [`docs/archive/v4-migration/phase2-tsx-migration-plan.md`](../archive/v4-migration/phase2-tsx-migration-plan.md).)*

## 1. Cross-Platform `rustsale-rul-worker` Packaging

`scripts/v4/package-rul-worker.sh [OUT_DIR]` compiles [`rul-core/src/rustsale_worker.rul`](../../rul-core/src/rustsale_worker.rul) with `rul` for four targets and produces a verifiable bundle:

```text
worker/manifest.json                          schema 1: protocol, git_commit, per-platform file/size/sha256
worker/SHA256SUMS                             `sha256sum -c` format
worker/linux-x86_64/rustsale-rul-worker
worker/linux-aarch64/rustsale-rul-worker
worker/macos-aarch64/rustsale-rul-worker
worker/windows-x86_64/rustsale-rul-worker.exe
```

`scripts/v4/verify-rul-worker.sh WORKER_DIR` checks `SHA256SUMS` against `manifest.json`, then on a matching host spawns the binary, sends `ping` -> expects `pong`, closes stdin -> expects exit `0`.

In Linux desktop packages (`packaging/linux/common.sh`), `rustsale-rul-worker` and all other pure-Rul binaries are installed under `/opt/rustsale-v4/` and launched strictly by absolute path (`app/worker/locate.ts`, verified statically by `scripts/v4/nsh-capabilities`).

## 2. Jobs in `.github/workflows/nsh-v4-app-no-rust.yml`

| Job | Toolchain | What It Verifies |
|---|---|---|
| `worker` | Rul `v1.3.1` | Builds 4-platform `rustsale-rul-worker`, runs `verify-rul-worker.sh`, uploads artifact |
| `app` | Rul `v1.3.1` + NSH `v0.10.1` + Bun `1.3.11` | Generates dev `buildConfig.generated.ts`, runs `(cd app && nsh check && nsh test)` (`0` Rust) |
| `conformance` | Rul `v1.3.1` + NSH `v0.10.1` | Compiles `rul-core/src/rustsale_worker.rul` and runs `rul-core/worker/conformance/test.sh --lifecycle` (handles, path containment, line boundaries, clean shutdown) |
| `buildcfg` | Bun `1.3.11` | Runs `scripts/v4/build-config`, `scripts/v4/nsh-capabilities`, `check-env-reads.ts`, and `ci-fail-on-secret.sh` |
| `zero-new-rust` | Bash + Python | Runs `scripts/v4/check-zero-new-rust.sh` (`0` tracked `.rs`, `Cargo.toml`, `Cargo.lock`) |

## 3. Release Signing Note (macOS / Windows)

Linux `.deb` and Arch `.pkg.tar.zst` packages build and install directly without external signing certificates. Cross-built macOS arm64 (ad-hoc `--sign -` in `heavy-check.yml`) and Windows x86_64 binaries still require Apple Developer ID / Windows Authenticode certificates for external Gatekeeper / SmartScreen distribution.
