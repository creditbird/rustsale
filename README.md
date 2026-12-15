# RustSale v4

Multi-channel Sales & CRM Desktop Application and Headless Server built on **NSH `v0.8.1` TSX** (`app/`, `0` lines of Rust) and **Rul `v1.3.1`** (`.rul` text/compact source compiled via `.rl` binary IR).

## Architecture Overview

RustSale v4 isolates UI rendering, pure-Rul domain services, and the two remaining specialized sidecars across strict process boundaries using newline-delimited JSON (NDJSON) over stdio or loopback HTTP.

```text
+------------------------------------------------------------------------------+
| Desktop Shell: app/ — NSH v0.8.1 TSX (0 lines of Rust)                       |
|   app/nsh.json has no "rust" key; `nsh check` & `nsh test` need no cargo     |
|   Communicates over stdio NDJSON with packaged binaries in /opt/rustsale-v4/ |
+-------------------+--------------------------------------+-------------------+
                    | stdio NDJSON                         | stdio NDJSON
                    | (docs/v4/WORKER_PROTOCOL.md)         | + async {"event":...}
                    v                                      v
+----------------------------------------+   +---------------------------------+
| 11 Pure-Rul v1.3.1 Native Binaries     |   | 2 Specialized Sidecars          |
| (0 GUI libs; scripts/v4/build-rul-*.sh)|   |                                 |
|  1. rustsale-rul-worker                |   | 12. rustsale-engine             |
|  2. rustsale-daemon                    |   |     Slim WhatsApp-only sidecar  |
|  3. rustsale-mcp                       |   |     (5 ops + WhatsAppSupervisor |
|  4. rustsale-cli (`rustsale`)          |   |     via whatsapp-rust; post-v4  |
|  5. rustsale-fb-poller                 |   |     target: pure-Rul `wa-rl`)   |
|  6. rustsale-campaign-scheduler        |   |                                 |
|  7. rustsale-zalo-worker (`zca-rl`)    |   | 13. cloak-runtime               |
|  8. rustsale-license-worker            |   |     Headless Chromium sidecar   |
|  9. rustsale-util-worker               |   |     for Google Maps scraping    |
| 10. rustsale-scraper-worker            |   +---------------------------------+
| 11. rustsale-media-worker              |
+----------------------------------------+
```

### Pure-Rul `v1.3.1` Binaries (11)

All 11 binaries compile directly from `rul-core/**/*.rul` with the Rul `v1.3.1` stdlib plus three vendored RFC modules in `rul-core/vendor/stdlib/{csv,zip,smtp}.rul` (`0` GUI/X11 libraries, `0` Cargo dependency):

| # | Binary | Build Script | Role |
|---|---|---|---|
| 1 | `rustsale-rul-worker` | `scripts/v4/build-rul-worker.sh` | SQLite WAL CRM, inbox/timeline, conversation normalizer, `CAP_NONE` AI rule engine |
| 2 | `rustsale-daemon` | `scripts/v4/build-rul-daemon.sh` | 24/7 loopback HTTP control plane (`127.0.0.1:8787`: `/healthz`, `/v1/rpc`, `/mcp`), child supervisor, SHA-256 auth, rate limiter, `audit.jsonl` |
| 3 | `rustsale-mcp` | `scripts/v4/build-rul-mcp.sh` | Standalone 10-tool MCP server (`2025-06-18`, `--stdio` and Streamable HTTP `--http`) |
| 4 | `rustsale-cli` | `scripts/v4/build-rul-cli.sh` | JSON-first CLI (`rustsale` / `rustsale-cli`, 15 command groups, token management, ASCII QR login) |
| 5 | `rustsale-fb-poller` | `scripts/v4/build-rul-fb-poller.sh` | Facebook comment automation poller (`--once` / `--loop`, AES-256-GCM token vault + TLS) |
| 6 | `rustsale-campaign-scheduler` | `scripts/v4/build-rul-campaign-scheduler.sh` | Unified multi-step campaign scheduler (`--claim` / `--complete`, SQLite WAL) |
| 7 | `rustsale-zalo-worker` | `scripts/v4/build-rul-zalo-worker.sh` | 100% pure-Rul Zalo worker powered by `zca-rl` (TLS + WebSocket + SQLite + zlib) |
| 8 | `rustsale-license-worker` | `scripts/v4/build-rul-license-worker.sh` | `secret_vault` (keyring/env/file) + compile-time fail-closed baked Supabase auth/billing & payment polling |
| 9 | `rustsale-util-worker` | `scripts/v4/build-rul-util-worker.sh` | `util.hardwareId`, `.xlsx`/`.csv` lead import (legacy `.xls` 1997 retired), SMTP test & email outreach |
| 10 | `rustsale-scraper-worker` | `scripts/v4/build-rul-scraper-worker.sh` | Facebook/GeoNames NET-1 ops with strict SSRF guard + Google Maps & Bounds supervisor (12 ops) |
| 11 | `rustsale-media-worker` | `scripts/v4/build-rul-media-worker.sh` | `attachments-spool` containment (5 ops) + FB/Email/WA outbox (6 ops) + pure-Rul ISO-18004 QR PNG renderer |

### Remaining Specialized Sidecars (2)

- **`rustsale-engine`** (`crates/rustsale-engine` + slim `crates/rustsale-core`): Reduced across Stages 3–4 by **`-151,336` net Rust LOC** (`-148,024` LOC in Stage 3 + `-3,312` LOC / `18` `.rs` files from removing `src-tauri/` in Stage 4; `Cargo.lock` pruned from 547 to 286 packages) to **only** 5 WhatsApp ops (`campaigns.startWhatsappCampaign`, `conversationNetwork.startWhatsappQr`, `conversationNetwork.cancelWhatsappQr`, `conversationNetwork.whatsappQrImage`, `conversationNetwork.disconnectWhatsappAccount`) plus the background `WhatsAppSupervisor` via `whatsapp-rust`. Post-v4 work replaces it with a pure-Rul `wa-rl` library.
- **`cloak-runtime`** (`sidecars/cloak-runtime`): Compiled Chromium automation sidecar (`bun run build:cloak-runtime`) used by `rustsale-scraper-worker` for headless Google Maps scraping.

For full architectural details, protocol limits, security controls, and QA benchmarks, see [docs/v4/ARCHITECTURE.md](docs/v4/ARCHITECTURE.md).

## Local Development & Verification

### Prerequisites

- **Rul `v1.3.1`** (`rul` on `PATH` or `RUL_BIN`) and matching stdlib (`RUL_STDLIB_DIR`)
- **NSH `v0.8.1`** (`nsh` CLI for TSX checking, testing, and desktop packaging)
- **Bun `1.3.11`** (for TypeScript test harnesses, build-config checks, and `cloak-runtime`)

### Common Commands

```bash
# Type-check and test the zero-Rust NSH TSX desktop shell
(cd app && nsh check && nsh test -j 1)

# Build any pure-Rul v1.3.1 binary outside the repository (example: worker + daemon)
scripts/v4/build-rul-worker.sh /tmp/rsv4-bin
scripts/v4/build-rul-daemon.sh /tmp/rsv4-bin

# Run build-config, capability-grant, and pure-Rul E2E test suites
bun test scripts/v4/build-config scripts/v4/nsh-capabilities
bun test rul-core/daemon/tests/daemon.e2e.test.ts

# Verify zero new Rust files or Cargo dependencies against base branch
scripts/v4/check-zero-new-rust.sh origin/master
```

> Full cross-target builds, parity runs, and release packaging execute on GitHub Actions (`.github/workflows/nsh-v4-app-no-rust.yml`, `.github/workflows/nsh-v4-core.yml`, `.github/workflows/build-deb.yml`, `.github/workflows/heavy-check.yml`).

## Linux Desktop Packaging

Linux desktop packages are built via [`.github/workflows/build-deb.yml`](.github/workflows/build-deb.yml):

- **Debian 13 & Ubuntu 24.04:** `.deb` built in target distro containers (`packaging/linux/build-deb-container.sh`)
- **Arch Linux / CachyOS:** `.pkg.tar.zst` built via `makepkg` in an Arch container (`packaging/linux/build-arch-container.sh`)

All desktop packages install under `/opt/rustsale-v4/` (exposing `/usr/bin/rustsale-v4`, `/usr/bin/rustsale`, `/usr/bin/rustsale-daemon`, `/usr/bin/rustsale-mcp`, and the worker/poller/scheduler binaries) and store local application data under `~/.local/share/rustsale-v4` (`app.id = com.rustsale.crm.v4`).

## Headless Server Mode (Podman Quadlet)

RustSale v4 runs 24/7 as a rootless headless server container with **all 13 headless binaries** in `/opt/rustsale-v4/` and **zero GTK4, WebKitGTK, X11, or Wayland packages** (enforced by build-time `dpkg` and `ldd` gates in [`packaging/container/Containerfile.headless`](packaging/container/Containerfile.headless)).

```bash
# Build the Debian 13 slim headless image from a staged directory containing the 13 binaries
podman build --format docker \
  -f packaging/container/Containerfile.headless \
  -t localhost/rustsale-headless:0.1.0-9 \
  /path/to/staged-13-binaries

# Install and start the rootless systemd Quadlet service (loopback 127.0.0.1:8787 only)
mkdir -p -m 0700 ~/.local/share/rustsale-headless ~/.config/rustsale-headless ~/.config/containers/systemd
install -m 0600 /dev/null ~/.config/rustsale-headless/env
cp packaging/container/rustsale-headless.container ~/.config/containers/systemd/
systemctl --user daemon-reload
systemctl --user enable --now rustsale-headless.service

# Create a scoped Bearer token and connect an MCP client over stdio
podman exec rustsale-headless rustsale token create \
  --data-dir /data --name agent --scopes inbox,timeline,read,crm_write,send
podman exec -i -e RUSTSALE_API_URL=http://127.0.0.1:8787 -e RUSTSALE_LOCAL_API_TOKEN="$TOKEN" \
  rustsale-headless rustsale-mcp --stdio
```

> **Operational note:** When running the Quadlet container with `ReadOnly=true` and invoking `googleMapsMore.prepareRuntime`, set `CLOAKBROWSER_CACHE_DIR=/data/.cache/cloakbrowser` in the container env file (`~/.config/rustsale-headless/env`) because the container root filesystem is read-only.

See [`packaging/container/README.md`](packaging/container/README.md) for secret-store modes (`env` vs `file`), backups, and operational notes.

## Documentation

- [docs/v4/ARCHITECTURE.md](docs/v4/ARCHITECTURE.md) — Official v4 GA 3-layer architecture, security controls, roadmap status, and QA benchmarks
- [docs/v4/WORKER_PROTOCOL.md](docs/v4/WORKER_PROTOCOL.md) — NDJSON stdio protocol, size limits, handle table, and error codes
- [docs/v4/rul-daemon.md](docs/v4/rul-daemon.md) — `rustsale-daemon` HTTP `/v1/rpc`, `/mcp`, auth scopes, rate limits, and audit log
- [docs/v4/rul-mcp.md](docs/v4/rul-mcp.md) — 10-tool `rustsale-mcp` server (`--stdio` and `--http`)
- [docs/v4/rul-cli.md](docs/v4/rul-cli.md) — `rustsale-cli` command groups and token/QR workflows
- [docs/v4/secret-store.md](docs/v4/secret-store.md) — `SecretStore` (`keyring` / `env` / `file`) design
- [docs/v4/build-config.md](docs/v4/build-config.md) — Build-time configuration and validation guards

## Legacy v3 Archive

The retired RustSale v3 codebase is preserved immutably on the read-only archive branch/tag **`archive/v3-master-2026-12-16`** / **`archive/v3-master`**. Active development targets RustSale v4 on `master`.
