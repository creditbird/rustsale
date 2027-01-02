<p align="center">
  <img src="packaging/linux/rsale.png" width="112" height="112" alt="RSale">
</p>

<h1 align="center">RSale</h1>

<p align="center">
  Native omnichannel sales CRM, local-first inbox, and headless automation server.<br>
  Built with NSH <code>0.10.1</code> TSX and pure Rul <code>v1.3.1</code> Compact <code>.rul</code> — zero Electron, zero Rust.
</p>

<p align="center">
  <a href="docs/README.md">Docs</a> ·
  <a href="docs/user-guide/README.md">User Guide</a> ·
  <a href="docs/v4/rul-cli.md">CLI</a> ·
  <a href="docs/v4/rul-mcp.md">MCP</a> ·
  <a href="packaging/container/README.md">Headless</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/NSH-0.10.1_GTK4-2563eb.svg" alt="NSH 0.10.1">
  <img src="https://img.shields.io/badge/Rul-v1.3.1_Compact_.rul-0f766e.svg" alt="Rul v1.3.1 Compact .rul">
  <img src="https://img.shields.io/badge/Linux-Desktop_%26_Headless_Podman-334155.svg" alt="Linux Desktop & Headless Podman">
  <img src="https://img.shields.io/badge/Automation-CLI--First_%2B_Thin_MCP-7c3aed.svg" alt="CLI-First + Thin MCP">
  <img src="https://img.shields.io/badge/Rust-0_lines-16a34a.svg" alt="0 Rust">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0_%2B_Commercial-b91c1c.svg" alt="License: AGPL-3.0 + Commercial"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.vi.md">Tiếng Việt</a>
</p>

---

## About

RSale is a local-first sales CRM and omnichannel messaging platform built to feel fast on desktop and stay lightweight on a headless server.

The Linux desktop app renders natively on **GTK 4 / NSH `0.10.1`** with pure TypeScript/TSX (`app/`, zero Rust). Every backend worker, daemon, CLI, and MCP binary compiles from **Rul `v1.3.1` Compact `.rul`** (`rul-core/`, zero Rust, zero GUI libraries).

## Core Features

| Area | What ships in RSale v4 |
|---|---|
| **Omnichannel Inbox (4 Channels)** | Unified conversations for **Zalo** (pure-Rul `zca-rl`), **WhatsApp** (pure-Rul `wa-rl`), **Facebook Messenger**, and **Email** — replies, reactions, pins, recall, forwarding, `@mentions`, link cards, clipboard paste, and multi-channel file/image sending. |
| **Native UI (GTK 4 / NSH `0.10.1`)** | Crisp `150ms` motion (`<= 200ms` cap, honors `reduceMotion()`), iOS-style frosted glass surfaces (`backdropFilter <= 16px`, zero glass inside `<List>` rows), and bundled chime notification sound. |
| **Local-First SQLite & Low RAM** | Per-user isolated SQLite WAL store (`<data-dir>/users/<user_id>/rsale.db` across Linux `~/.local/share/rsale`, macOS `~/Library/Application Support/rsale`, and Windows `%LOCALAPPDATA%\rsale`, with automatic legacy `rustsale.db` → `rsale.db` migration), `rsale-zalo-worker` ~12–13 MiB RSS (THP disabled + scratch trim), and `rsale-media-worker` ~18 MiB RSS with `<= 320px` local thumbnail cache (`thumbs/`). |
| **Lead Gen & CRM Pipeline** | Google Maps headless scraping (`cloak-runtime`), leads/categories/contacts/deals Kanban pipeline, multi-step campaigns, quick replies & templates, `.csv`/`.xlsx` lead import & `.csv` export, and `.rsbak` backup/restore. |
| **CLI-First + Thin MCP** | Full-coverage `rsale-cli` (25 groups, `--json --compact --fields ... --limit 20`), thin 16-tool `rsale-mcp` (~1,211 cl100k tokens), and compact AI skill [`skills/rsale-cli/SKILL.md`](skills/rsale-cli/SKILL.md) (~680 tokens). |

> **Proxy:** the Google Maps email lookup honours `HTTP_PROXY` / `HTTPS_PROXY` and asks the proxy for the IP address it has already checked, not the host name. It relies on the proxy following the requested address rather than re-routing by `Host` or TLS SNI. A `NO_PROXY` entry written as a host name does not apply to these lookups.

## Quick Start

### 1. Desktop Linux

| Distro | Package | Notes |
|---|---|---|
| Ubuntu 24.04 / Debian 13 | `rsale_<ver>_amd64.deb` | Built in target distro container (`packaging/linux/build-deb-container.sh`) |
| Arch Linux / CachyOS | `rsale-<ver>-x86_64.pkg.tar.zst` | Built via `PKGBUILD` (`packaging/linux/build-arch-container.sh`) |
| Fedora | `rsale-*.rpm` | Spec in `packaging/linux/rsale.spec` |

All desktop packages install to `/opt/rsale/` and store data in `~/.local/share/rsale` (app id `com.rsale.crm`):

- **GUI:** `/usr/bin/rsale` (launcher script, wraps `/opt/rsale/RSale` with glibc arena limits)
- **CLI:** `/usr/bin/rsale-cli` (legacy compat symlinks: `/usr/bin/rustsale`, `/usr/bin/rustsale-cli`)
- **MCP:** `/usr/bin/rsale-mcp` (legacy compat symlink: `/usr/bin/rustsale-mcp`)

See [`packaging/linux/README.md`](packaging/linux/README.md) for install verification and build-time settings.

### 2. Headless Server (Podman Quadlet)

Run 24/7 on a Linux VPS with **0 GTK4 / WebKitGTK / X11 / Wayland** packages (`debian:13-slim`, rootless UID 1000, loopback `127.0.0.1:8787` only). Inside the headless container (no GUI), `/usr/bin/rsale` points directly to `rsale-cli`.

```bash
# Build from a directory containing the 17 headless Linux x86_64 binaries
podman build --format docker \
  -f packaging/container/Containerfile.headless \
  -t localhost/rsale-headless:0.1.0-71 \
  /path/to/staged-17-binaries

# Install and start the rootless systemd Quadlet unit
mkdir -p -m 0700 ~/.local/share/rustsale-headless ~/.config/rustsale-headless ~/.config/containers/systemd
install -m 0600 /dev/null ~/.config/rustsale-headless/env
cp packaging/container/rsale-headless.container ~/.config/containers/systemd/
systemctl --user daemon-reload
systemctl --user enable --now rsale-headless.service

# Create a scoped Bearer token (printed once; stored as SHA-256)
podman exec rsale-headless rsale token create \
  --data-dir /data --name agent --scopes inbox,timeline,read,crm_write,send
```

See [`packaging/container/README.md`](packaging/container/README.md) for secret-store modes (`env` / `file`), backup, and operations.

### 3. CLI-First & Thin MCP

Use `rsale-cli` directly in terminals, scripts, and AI agents with token-saving flags (`--compact`, `--fields`, `--limit`, default `20`, must be `>= 1`):

```bash
export RSALE_URL=http://127.0.0.1:8787
export RSALE_TOKEN_FILE=~/.config/rsale/agent.token   # or RSALE_TOKEN (legacy RUSTSALE_* also read)

rsale-cli status
rsale-cli --json --compact --fields id,name,status --limit 20 leads list
rsale-cli --json --compact inbox unread
rsale-cli --help                                      # 1,367 B (~400 tokens), 25 groups
```

Set up your AI clients in one command (the token is stored `0600` and not printed; presets `readonly` | `crm` default | `full`):

```bash
rsale-cli agent setup --install-skills --register-mcp auto
rsale-cli agent status
rsale-cli agent print-config --client codex   # prints only, writes nothing
```

Command-specific secret env fallbacks (flags override env): `RSALE_SMTP_PASSWORD` (`smtp create`) and `RSALE_FB_TOKEN` (`facebook pages`).

Connect the **thin 16-tool `rsale-mcp`** (~1,211 cl100k tokens) directly over stdio — no `mcp-remote` proxy required — and pair it with [`skills/rsale-cli/SKILL.md`](skills/rsale-cli/SKILL.md) (~680 tokens) for full CLI coverage:

```json
{
  "mcpServers": {
    "rsale": {
      "command": "/usr/bin/rsale-mcp",
      "args": ["--stdio", "--api-url", "http://127.0.0.1:8787", "--token-file", "/path/to/agent.token"]
    }
  }
}
```

## Architecture

RSale isolates UI, domain workers, and browser automation across strict OS process boundaries over stdio NDJSON (`docs/v4/WORKER_PROTOCOL.md`) and loopback HTTP (`127.0.0.1:8787`):

```text
app/  (NSH 0.10.1 pure TSX, 0 Rust)
  │
  ├── stdio NDJSON ──▶ rul-core/ (12 pure-Rul v1.3.1 Compact .rul binaries, 0 GUI libs)
  │                      • rsale-rul-worker          SQLite WAL CRM, inbox/timelines, AI rules
  │                      • rsale-daemon              Loopback HTTP /healthz, /v1/rpc, /mcp supervisor
  │                      • rsale-cli / rsale-mcp        25-group CLI + thin 16-tool MCP server
  │                      • rsale-zalo-worker         Pure-Rul Zalo worker (zca-rl)
  │                      • rsale-wa-worker           Thin pure-Rul WhatsApp worker sidecar (wa-rl)
  │                      • rsale-media-worker        Spool, <=320px thumbnails, QR PNG, FB/Email/WA outbox
  │                      • rsale-scraper-worker      Google Maps & catalog scraper + NET-1 SSRF guard
  │                      • rsale-util-worker         HWID, .csv/.xlsx import, SMTP test & email outreach
  │                      • rsale-license-worker      Secret vault + compile-time baked Supabase Google Auth
  │                      • rsale-fb-poller           Facebook comment automation poller
  │                      • rsale-campaign-scheduler  Multi-step campaign scheduler
  │
  └── scraper exec ──▶ sidecars/cloak-runtime (headless Chromium sidecar for Google Maps)
```

## Development & Docs Index

- **Prerequisites:** Rul `v1.3.1` (`rul` + `RUL_STDLIB_DIR`), NSH `v0.10.1` (`nsh`), Bun `1.3.11` (`bun`).
- **Policy:** **0 lines of Rust** repo-wide (`0` `.rs`, `Cargo.toml`, or `Cargo.lock`) and **100% Compact `.rul`** (`rul-core/**/*.rul`, excluding `rul-core/vendor/stdlib/`).

```bash
# Desktop TSX type-check, build, and headless test suite
(cd app && nsh check && nsh build && nsh test -j 2)

# Build any pure-Rul binary outside the repository
scripts/v4/build-rul-worker.sh /tmp/rsale-bin
scripts/v4/build-rul-cli.sh /tmp/rsale-bin
scripts/v4/build-rul-mcp.sh /tmp/rsale-bin
scripts/v4/build-rul-daemon.sh /tmp/rsale-bin

# Verify zero-Rust, Compact .rul, config/capability guards, and E2E suites
scripts/v4/check-zero-new-rust.sh origin/master
scripts/v4/check-compact-rul.sh
bun test scripts/v4/build-config scripts/v4/nsh-capabilities
bun test rul-core/cli rul-core/mcp/tests rul-core/daemon/tests
```

### Documentation

| Guide | Covers |
|---|---|
| [docs/README.md](docs/README.md) | Full documentation index & archive boundary |
| [docs/v4/ARCHITECTURE.md](docs/v4/ARCHITECTURE.md) | 3-layer architecture, RAM/perf benchmarks, security controls, CI |
| [docs/v4/rul-cli.md](docs/v4/rul-cli.md) | `rsale-cli` 25 groups, `--fields`/`--compact`/`--limit`, env precedence |
| [docs/v4/rul-mcp.md](docs/v4/rul-mcp.md) | Thin 16-tool `rsale-mcp` (`--stdio` & `--http`, MCP `2025-06-18`) |
| [docs/v4/rul-daemon.md](docs/v4/rul-daemon.md) | `rsale-daemon` `/healthz`, `/v1/rpc`, `/mcp`, scopes, rate limits |
| [docs/local-api.md](docs/local-api.md) | Local API HTTP & RPC reference, scopes, image safety, audit log |
| [docs/v4/WORKER_PROTOCOL.md](docs/v4/WORKER_PROTOCOL.md) | NDJSON framing, op groups, handle table, limits, idempotency |
| [rul-core/README.md](rul-core/README.md) | Pure-Rul `v1.3.1` Compact `.rul` layout, region budgets, build scripts |
| [packaging/linux/README.md](packaging/linux/README.md) | Linux `.deb` / Arch / `.rpm` packaging & build-time Supabase guard |
| [packaging/container/README.md](packaging/container/README.md) | Rootless Podman Quadlet headless server deployment |
| [docs/user-guide/README.md](docs/user-guide/README.md) | End-user guide (Vietnamese) across all 12 screens |
| [skills/rsale-cli/SKILL.md](skills/rsale-cli/SKILL.md) | Compact AI agent skill (~680 tokens) for `rsale-cli` |

## License, Editions & Trademarks

RSale is dual-licensed under the **[GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)** and **[CreditBird Commercial Licenses](COMMERCIAL-LICENSE.md)**:

- **Open Source / Self-Build (Free — AGPL-3.0):** Build and run RSale from source for free. Self-builds compiled without official release Supabase auth settings (`RUSTSALE_DEV_BUILD=1` for local packaging) automatically run with the startup sign-in gate disabled.
- **Official Prebuilt Releases (Free — Google Sign-In):** Ready-to-install packages (`.deb`, `.rpm`, Arch `.pkg.tar.zst`) published by CreditBird are **free** — just sign in with your Google account (community support via GitHub Issues/Discussions).
- **Commercial / Enterprise License:** Required if you modify RSale for closed-source distribution, white-labeling, or hosted SaaS without AGPL-3.0 source disclosure obligations. See [`COMMERCIAL-LICENSE.md`](COMMERCIAL-LICENSE.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md), or contact us at [creditbirdtech.com](https://creditbirdtech.com).
- **Trademarks:** **RSale** and **CreditBird** names and logos are trademarks of CreditBird Technology Co., Ltd. and are not licensed under AGPL-3.0.

## Legacy Archive

The retired v3 codebase is preserved on the read-only git branch/tag `archive/v3-master-2026-12-16` / `archive/v3-master`. Historical v2/Tauri, v3, and completed v4 migration documents are archived under [`docs/archive/`](docs/archive/README.md).
