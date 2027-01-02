# RSale Documentation

Active documentation for **RSale v4** (`master`): **NSH `v0.10.1` pure TSX** (`app/`, 0 Rust) + **12 pure-Rul `v1.3.1` Compact `.rul` binaries** (`rul-core/`) + `cloak-runtime` headless scraper sidecar.

For the project overview and quick start, see [README.md](../README.md) ([Tiếng Việt](../README.vi.md)).

---

## Core Architecture & Protocols

| Document | Description |
|---|---|
| [v4/ARCHITECTURE.md](v4/ARCHITECTURE.md) | 3-layer process architecture, 12 pure-Rul binaries + `cloak-runtime`, Wave 1/2/3 delivery, RAM & latency benchmarks, security controls |
| [v4/WORKER_PROTOCOL.md](v4/WORKER_PROTOCOL.md) | Stdio NDJSON protocol, op groups (`read` vs `effect`), generational DB handles, payload limits, idempotency, async sidecar framing |
| [v4/CONVERSATIONS.md](v4/CONVERSATIONS.md) | Pure-Rul `CAP_NONE` multi-channel normalizer and conversation helpers (Zalo, WhatsApp, Messenger, Email) |
| [v4/rul-core-db.md](v4/rul-core-db.md) | SQLite WAL schema, CRM, inbox, timelines, campaigns, templates, settings, Facebook, and scraper ops |
| [v4/secret-store.md](v4/secret-store.md) | Pure-Rul `secret_vault.rul` backends (`keyring`, `env`, `file`) and strict `0700`/`0600` rules |
| [v4/build-config.md](v4/build-config.md) | Compile-time Supabase config generation (`scripts/v4/build-config`) and fail-closed secret guards |
| [v4/molecular-state-machine-matrix.md](v4/molecular-state-machine-matrix.md) | End-to-end UI/worker state transition matrix across channels and campaigns |
| [rul-core/README.md](../rul-core/README.md) | `rul-core/` module map, Compact `.rul` rules, region limits (`<= 64`), build scripts, and tests |

## CLI, MCP & Local API Automation

| Document | Description |
|---|---|
| [v4/rul-cli.md](v4/rul-cli.md) | `rsale-cli` (25 groups, `--fields`/`--compact`/`--limit`, `RSALE_*` env precedence, `.csv`/`.xlsx` import, `.rsbak` backup/restore) |
| [v4/rul-mcp.md](v4/rul-mcp.md) | Thin 16-tool `rsale-mcp` (`--stdio` and `--http`, MCP `2025-06-18`, ~1,211 cl100k tokens) |
| [v4/rul-daemon.md](v4/rul-daemon.md) | `rsale-daemon` loopback HTTP server (`/healthz`, `/v1/rpc`, `/mcp`), 5 Bearer scopes, rate limits, `audit.jsonl` |
| [local-api.md](local-api.md) | Concise Local API HTTP/RPC & MCP reference, scopes (`conversations.markUnread` in `crm_write`), and image safety rules |
| [design-system.md](design-system.md) | UI design system for `app/` (RS #494): tokens, 4/8 grid, motion, inbox row, corner channel icon, chat header, bubbles, composer |
| [skills/rsale-cli/SKILL.md](../skills/rsale-cli/SKILL.md) | Compact AI agent skill (~680 tokens) for driving `rsale-cli` |

## Packaging, Deployment & CI

| Document | Description |
|---|---|
| [packaging/linux/README.md](../packaging/linux/README.md) | Linux `.deb` (Ubuntu 24.04 / Debian 13), Arch `.pkg.tar.zst`, and `.rpm` packaging |
| [packaging/container/README.md](../packaging/container/README.md) | 24/7 rootless Podman Quadlet headless server container (0 GTK4/X11/Wayland) |
| [v4/ci-gates.md](v4/ci-gates.md) | Rust-free CI workflows (`nsh-v4-app-no-rust.yml`, `nsh-v4-core.yml`, `build-deb.yml`, `heavy-check.yml`, `release.yml`) |
| [v4/ci-app-no-rust.md](v4/ci-app-no-rust.md) | Cross-platform Rul worker packaging and Rust-free `app/` CI gate |
| [v4/ui-baseline/README.md](v4/ui-baseline/README.md) | Visual regression capture and comparison baseline |

## User Guide & Integrations

| Document | Description |
|---|---|
| [user-guide/README.md](user-guide/README.md) | End-user guide in Vietnamese covering all 12 RSale modules |
| [CP.md](CP.md) | Omnichannel messaging & fault-tolerance design patterns (CP-1 through CP-6) |
| [FACEBOOK_OAUTH_FLOW.md](FACEBOOK_OAUTH_FLOW.md) | Facebook Page OAuth flow & local token vault security boundaries |
| [google_oauth_license_setup.md](google_oauth_license_setup.md) | Google (Gmail) OAuth PKCE setup on Google Cloud Console & Supabase for RSale license sign-in |
| [payos_webhook_guide.md](payos_webhook_guide.md) | PayOS VietQR payment webhook integration with Supabase |
| [sepay_webhook_guide.md](sepay_webhook_guide.md) | SePay payment webhook integration with Supabase |
| [IMPLEMENTATION_COMPLETION_HARNESS.md](IMPLEMENTATION_COMPLETION_HARNESS.md) | Verification harness and completion gates for implementation work |

## Historical Archive

> [!NOTE]
> Everything under [`docs/archive/`](archive/README.md) is **historical and read-only** (retired v2/Tauri/Svelte docs, retired v3 Rust docs, past investigation plans, supervisor reports, and completed v4 migration milestones). Never use archived documents as current architecture or API specifications.
