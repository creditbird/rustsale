# RSale v4 Architecture

- **Repository:** `creditbird/rustsale` — active v4 codebase on **`master`** (legacy v3 preserved immutably on `archive/v3-master-2026-12-16` / `archive/v3-master`)
- **Stack:** **NSH `v0.10.1` pure TSX** (`app/`, `0` Rust) + **12 pure-Rul `v1.3.1` Compact `.rul` native binaries** (`rul-core/`, `70` tracked non-vendor `.rul` files, `0` Rust) + **1 specialized sidecar** (`cloak-runtime` headless Chromium for Google Maps scraping).

---

## 1. Three-Layer Process Topology

RSale v4 isolates UI rendering, pure-Rul domain services, and headless browser scraping into independent OS processes communicating over newline-delimited JSON (NDJSON) stdio pipes or loopback HTTP. There is **zero Rust code** in the repository (`0` tracked `.rs`, `Cargo.toml`, or `Cargo.lock` files).

```text
+---------------------------------------------------------------------------------+
| Layer 1 — Desktop Shell: app/ (NSH v0.10.1 pure TSX, GTK 4, 0 lines of Rust)    |
|   - app/nsh.json has NO "rust" key; `nsh check/build/test` need no Cargo        |
|   - 150ms motion (<=200ms cap, honors reduceMotion) + iOS frosted glass (<=16px)|
|   - Strict capability allowlist: absolute paths under /opt/rsale/ only    |
|   - Pooled worker client (1 rw writer + N ro readers) + Rul sidecar supervisors |
|   - <=320px thumbnail pipeline (${dataDir}/thumbs, 0 image bytes in QuickJS)    |
|   - Isolated local data dir: ~/.local/share/rsale (com.rsale.crm)   |
+---------------------+--------------------------------------+--------------------+
                      | stdio NDJSON                         | stdio NDJSON
                      | (WORKER_PROTOCOL.md)                 | + {"event": ...}
                      v                                      v
+--------------------------------------------+  +---------------------------------+
| Layer 2 — 12 Pure-Rul v1.3.1 Binaries      |  | Layer 3 — Scraper Sidecar (1)   |
| (rul-core/**/*.rul, Compact .rul, 0 GUI)   |  |                                 |
|   - Core CRM/Inbox/AI: rsale-rul-worker |  | - cloak-runtime (Bun/Chromium): |
|   - Control plane:     rsale-daemon     |  |     Headless Chromium driver    |
|   - CLI & Thin MCP:    rsale-cli, rsale-mcp|  |     for Google Maps scraping    |
|   - Background jobs:   rsale-fb-poller, |  +---------------------------------+
|                rsale-campaign-scheduler |
|   - Channel & domain sidecars:             |
|       rsale-zalo-worker (zca-rl)        |
|       rsale-wa-worker   (wa-rl)         |
|       rsale-license-worker              |
|       rsale-util-worker                 |
|       rsale-scraper-worker              |
|       rsale-media-worker                |
+--------------------------------------------+
```

In **Headless Server Mode** (§6), Layer 1 is omitted completely: `rsale-daemon` serves as the 24/7 supervisor and loopback HTTP/MCP control plane (`127.0.0.1:8787`), orchestrating Layer 2 and Layer 3 inside a rootless Podman container with zero GUI libraries.

---

## 2. Desktop UI Architecture (`app/`, NSH `v0.10.1`)

- **Native GTK 4 Runtime:** Prebuilt NSH `v0.10.1` runner (`0` Rust). WebKitGTK 6.0 is lazy-loaded via `dlopen` only on first WebView use (no `DT_NEEDED` link).
- **Motion & Frosted Glass (Wave 1 — `RS #456`):**
  - Standardized `150ms` transitions (ceiling `<= 200ms`, zero `transition-all`) across popovers, modals, toasts, info drawer, and image gallery (`MOTION_OVERLAY = 150ms`, tooltip delay `180ms`), respecting `reduceMotion()` on every animated surface.
  - iOS-style frosted glass (`backdropFilter <= 16px`, `glassEffect: "regular"` on gallery HUD/filmstrip; `blur(14px)` on popovers/selects/toasts; `blur(12px)` on thread banner, composer, drawer sticky header, and pinned reaction bar; `blur(6px)` on modal backdrops). **Zero** glass or per-row reactive signals inside virtualized `<List>` rows.
- **Memory & Media Pipeline (`RS #451`, `RS #454`):**
  - `rsale-media-worker` generates bounded `<= 320px` cached thumbnails (`<dataDir>/thumbs/<sha256>_<edge>.jpg|png`) with pure-Rul header bomb guards and fail-closed GIF validation. UI renders thumbnails via `file://` URLs through a 48-entry epoch-fenced LRU (`0` raw image bytes enter the QuickJS heap).
  - Bundled two-note notification chime (`app/assets/notification.wav`, `capabilities.audio = true`) plays across all 4 channels when enabled.

---

## 3. Process Isolation, Data Boundaries & NDJSON Protocol

### 3.1 Isolated Data Directory

- **Desktop (Linux / macOS / Windows):** `app/nsh.json` pins `"id": "com.rsale.crm"`, `"singleInstance": true`, and stores per-user state under `<baseDataDir>/users/<user_id>/` (Linux `~/.local/share/rsale`, macOS `~/Library/Application Support/rsale`, Windows `%LOCALAPPDATA%\rsale`, supporting both `/` and `\` path separators). SQLite WAL files (`users/<user_id>/rsale.db`, `administrative-catalog/catalog.db`), spools (`attachment-spool/`, `attachments-spool/`, `import-spool/`, `qr-spool/`, `exports/`, `open-cache/`, `thumbs/`), and vault state are isolated per user and automatically migrate legacy `rustsale.db` → `rsale.db` atomically without overwriting existing `rsale.db` or following symlinks.
- **Headless / Server:** Data location comes from `--data-dir` / `RSALE_DATA_DIR` (fallback `RUSTSALE_DATA_DIR`; container default `/data`, host volume `~/.local/share/rustsale-headless`), enforced to mode `0700` with `0600` state files (`rsale.db`, `local-api-clients.json`, `audit.jsonl`, `secrets/*`).

### 3.2 Process & Capability Boundaries

- **Absolute packaged paths only:** Both `app/` (`app/worker/locate.ts`, `app/sidecars/rulSidecar.ts`) and `rsale-daemon` launch child binaries via absolute paths under `/opt/rsale/` (or explicit overrides) and never search `PATH`. `scripts/v4/nsh-capabilities` statically verifies every capability grant in `app/nsh.json`.
- **Crash isolation & recovery:** Every worker/sidecar runs as a separate child process. Crashes fail pending calls with `WORKER_EXITED`, trigger bounded supervisor restarts, and cause `rsale-rul-worker` clients to reopen SQLite handles.
- **Opaque generational DB handles:** `rsale-rul-worker` issues 53-bit opaque handles (`salt << 33 | generation << 4 | slot`, max 16 open DBs per worker, `SQLITE_OPEN_NOFOLLOW`, relative path containment inside `dataDir`), preventing ABA aliasing across closes or restarts.
- **SQLite WAL pooling:** The desktop pool runs 1 `rw` writer worker (`effect` ops) + N `ro` reader workers (`read` ops).

### 3.3 NDJSON Protocol Limits (`WORKER_PROTOCOL.md`)

| Rule / Limit | Value | Enforcement |
|---|---|---|
| Request JSON parser limit | `524,288 B` (`512 KiB`) | Worker returns `-100`; client refuses `> 512 KiB` (`REQUEST_TOO_LARGE`) |
| Request line buffer | `1,048,576 B` (`1 MiB`) | Worker returns `-106` and stays alive |
| Reply payload cap | `1,000,000 B` (`~1 MB`) | Worker returns `-102`; timelines stop at `700,000 B` page budget with `nextCursor` |
| Binary payloads (media, QR, imports) | **File path only** | Passed via spool files under `dataDir`; no inline base64 over worker NDJSON |
| List queries | **Cursor-paged** | Unbounded table fetches are forbidden |
| Operation grouping | `read` vs `effect` | Deny-by-default as `effect` |
| Async notifications | `{"event":"<name>","data":...}` | Unsolicited lines for QR login, campaign/import/scraper progress, and channel state |

---

## 4. Binary & Sidecar Inventory (12 Pure-Rul + 1 Sidecar)

### 4.1 Pure-Rul `v1.3.1` Compact `.rul` Binaries (12)

All 12 binaries compile from `rul-core/**/*.rul` (`70` tracked non-vendor `.rul` files, 100% Compact `.rul` enforced by `scripts/v4/check-compact-rul.sh`) with the Rul `v1.3.1` stdlib plus three vendored RFC modules in `rul-core/vendor/stdlib/{csv,zip,smtp}.rul`. Every binary links **zero** GTK4/WebKit/X11 libraries and respects Rul's `<= 64` `region_decl` limit.

| # | Binary | Source & Build Script | Role & Operations |
|---|---|---|---|
| 1 | `rsale-rul-worker` | `rul-core/src/rsale_worker.rul`<br>`scripts/v4/build-rul-worker.sh` | SQLite WAL CRM, leads/deals/categories, inbox & timeline queries, templates, campaigns, spool queue, conversation normalizer, `CAP_NONE` AI rules |
| 2 | `rsale-daemon` | `rul-core/daemon/*.rul`<br>`scripts/v4/build-rul-daemon.sh` | 24/7 loopback HTTP control plane (`127.0.0.1:8787`: `/healthz`, `/v1/rpc`, `/mcp`) + `--desktop` unified single-owner NDJSON/Unix socket (`daemon.lock`/`daemon.sock`), child supervisor, SHA-256 auth (5 scopes), sliding-window rate limiter, `audit.jsonl`, 5s campaign tick (`38/64` regions) |
| 3 | `rsale-mcp` | `rul-core/mcp/*.rul`<br>`scripts/v4/build-rul-mcp.sh` | Thin 16-tool MCP server (`2025-06-18`, `--stdio` & `--http`, ~1,211 cl100k tokens, `23/64` regions; compat symlink `rustsale-mcp`) |
| 4 | `rsale-cli` | `rul-core/cli/*.rul`<br>`scripts/v4/build-rul-cli.sh` | CLI-first JSON tool across **25 groups** with `--fields`/`--compact`/`--limit`, token management, `agent` AI-client setup, `.csv`/`.xlsx` import & `.csv` export, `.rsbak` backup/restore, ASCII QR (`37/64` regions; headless alias `rsale`, compat `rustsale`/`rustsale-cli`) |
| 5 | `rsale-fb-poller` | `rul-core/facebook/*.rul`<br>`scripts/v4/build-rul-fb-poller.sh` | Facebook Comment Automation poller (`--once` / `--loop`) with AES-256-GCM vault decryption, TLS Graph API calls, and clean `signalfd` shutdown |
| 6 | `rsale-campaign-scheduler` | `rul-core/campaigns/*.rul`<br>`scripts/v4/build-rul-campaign-scheduler.sh` | Unified multi-step campaign scheduler (`--claim` / `--complete`) over SQLite WAL with stale-claim recovery |
| 7 | `rsale-zalo-worker` | `rul-core/zalo/*.rul`, `rul-core/zalo/vendor/zca_*.rul`<br>`scripts/v4/build-rul-zalo-worker.sh` | 100% pure-Rul Zalo worker built on `zca-rl` (QR login, WebSocket listener, media/link cards, DB self-heal, 4-tier uncapped group member scan, THP-disabled low-RAM `44/64` regions) |
| 8 | `rsale-wa-worker` | `rul-core/wa/*.rul`, `rul-core/wa/vendor/wa_*.rul`<br>`scripts/v4/build-rul-wa-worker.sh` | 100% pure-Rul WhatsApp sidecar built on `wa-rl` (replaces retired Rust `rsale-engine`: Noise/Signal/WebSocket/QR pair, history sync, mentions, reactions, campaigns, avatar/CDN TLS) |
| 9 | `rsale-license-worker` | `rul-core/common/secret_vault.rul`, `rul-core/license/*.rul`<br>`scripts/v4/build-rul-license-worker.sh` | `secret_vault` (keyring/env/file), 10 `license.*` ops, compile-time fail-closed baked Supabase auth/billing, and 3s monotonic payment polling loop |
| 10 | `rsale-util-worker` | `rul-core/util/*.rul`, `rul-core/vendor/stdlib/{csv,zip,smtp}.rul`<br>`scripts/v4/build-rul-util-worker.sh` | `util.hardwareId`, `.xlsx`/`.csv` lead import (`.xls` 1997 retired), `templates.testSmtpConnection`, `campaigns.sendEmailOutreach` |
| 11 | `rsale-scraper-worker` | `rul-core/scraper/*.rul`, `rul-core/vendor/stdlib/zip.rul`<br>`scripts/v4/build-rul-scraper-worker.sh` | NET-1 ops (`facebook.discoverPages`, `facebook.saveAccount`, `catalog.loadCountry`) with SSRF guard + 12 Google Maps & Bounds supervisor ops |
| 12 | `rsale-media-worker` | `rul-core/media/*.rul`, `rul-core/vendor/stdlib/smtp.rul`<br>`scripts/v4/build-rul-media-worker.sh` | `attachments-spool` containment, `<= 320px` thumbnail cache (`libgdk-pixbuf-2.0` + header bomb/GIF guards), clipboard image staging, pure-Rul ISO-18004 QR PNG renderer, and FB/Email/WA outbox ops |

### 4.2 Specialized Sidecar (1)

| # | Binary | Source | Role & Scope |
|---|---|---|---|
| 13 | `cloak-runtime` | `sidecars/cloak-runtime` (`bun run build:cloak-runtime`) | Compiled headless Chromium automation sidecar invoked by `rsale-scraper-worker` for Google Maps scraping. |

---

## 5. Security Architecture & Hardening Controls

1. **SSRF Protection (IPv4, IPv6 & IPv4-Mapped IPv6):**
   - `rsale-scraper-worker` and `rsale-media-worker` enforce HTTPS-only production host allowlists and validate resolved socket addresses before connecting, blocking loopback, RFC 1918 private, link-local/cloud metadata (`169.254.0.0/16`, `fe80::/10`), ULA (`fc00::/7`), unspecified, and IPv4-mapped IPv6 (`::ffff:0:0/96`) addresses.
2. **Spool & Import Containment (`O_NOFOLLOW`, `0700`/`0600`, Symlink Rejection):**
   - Media staging, thumbnail cache, attachment downloads, lead imports, QR PNGs, and audit/secret writes use `O_NOFOLLOW` + `fstat` regular-file verification, `0700`/`0600` modes, and strict size/dimension caps (`<= 25 MiB` media spool, `<= 32 MiB` lead import, `<= 10 MiB` & `<= 24 MP` daemon image send, `<= 8 MiB` attachment read).
   - `rsale-cli leads import` rejects symlink `--file` arguments (exit 2) and writes unique per-invocation spool files (`import-spool/cli-import-<pid>-<ns>.<ext>`) safe for parallel imports.
   - `rsale-media-worker` startup sweep only removes `attachment-spool` entries older than `300s` (`RS #451`), preventing cold-boot paste races.
3. **Compile-Time Fail-Closed Supabase Baking (`rsale-license-worker`):**
   - `scripts/v4/build-config/build-config.ts --release` and `scripts/v4/build-rul-license-worker.sh` reject missing values, placeholders, `sb_secret_*` keys, and non-`anon` JWTs without echoing secret values.
4. **Secret Vault, SMTP Zeroization & Redaction:**
   - `rul-core/common/secret_vault.rul` provides `keyring`, `env` (`RUSTSALE_SECRET_<NAME>`), and `file` (`0700`/`0600`, `O_NOFOLLOW`, `<= 64 KiB`) backends.
   - `rsale-util-worker` calls `smtp::zero_secrets()` after each SMTP exchange and redacts credentials from errors.
   - `rsale-daemon` stores only SHA-256 hashes of Bearer tokens in `local-api-clients.json`, verifies in constant time, enforces `conversations.markUnread` under `crm_write`, and logs zero tokens/secrets to `audit.jsonl`.
5. **Zero-Rust & Compact `.rul` CI Guards:**
   - `scripts/v4/check-zero-new-rust.sh` guarantees `0` tracked `.rs`, `Cargo.toml`, or `Cargo.lock` files repo-wide.
   - `scripts/v4/check-compact-rul.sh` guarantees `100%` Compact `.rul` across all non-vendor `rul-core/**/*.rul` files (`0` canonical `node $` lines).

---

## 6. Headless Server & Container Mode

- **Container Image (`packaging/container/Containerfile.headless`):**
  - Base: `debian:13-slim` (`chromium`, `libsqlite3-0`, `libssl3`, `zlib1g`, `libgdk-pixbuf-2.0-0`, `ca-certificates`, `curl`, `socat`, `tini`).
  - Bundles all **13 headless binaries** (12 pure-Rul + `cloak-runtime`) under `/opt/rsale/`. Exposes `/usr/bin/rsale -> rsale-cli` (plus `/usr/bin/rsale-cli`, `/usr/bin/rsale-mcp`, and compat symlinks `rustsale`, `rustsale-cli`, `rustsale-mcp`).
  - Build-time `dpkg` and `ldd` gates guarantee **0** GTK4/WebKitGTK/X11/Wayland packages or linked libraries.
  - Runs rootless (`UID/GID 1000`, `--userns=keep-id`, `umask 0077`, `--read-only`, `--cap-drop=ALL`, `no-new-privileges:true`) under `tini -g` alongside `rsale-fb-poller --loop`.
- **Deployment Unit:** [`packaging/container/rsale-headless.container`](../../packaging/container/rsale-headless.container) and [`packaging/container/README.md`](../../packaging/container/README.md).

---

## 7. Delivery Milestones (Epic `#131` → Waves 1–3)

| Milestone | Issues / PRs | Status | Outcome |
|---|---|---|---|
| **Stages 1–4** | `#376`–`#381` | **Done** | 100% Rul `v1.3.1` `.rul` syntax, RFC stdlib (`csv`, `zip`, `smtp`), modular pure-Rul sidecars, GA cutover on `master`, v3 archived (`archive/v3-master-2026-12-16`) |
| **Pure-Rul WhatsApp & 0 Rust** | `#385` | **Done** | Replaced `rsale-engine` with pure-Rul `rsale-wa-worker` (`wa-rl`); reached **0 tracked `.rs` / `Cargo.toml` / `Cargo.lock` repo-wide** |
| **Compact `.rul` & Regions** | `#448`, `#449` | **Done** | 100% Compact `.rul` across all non-vendor `rul-core/**/*.rul` + CI gate (`-51.4%` bytes, 2x faster `rul check`); consolidated regions (`cli` 57→32, `zalo-worker` 49→44) |
| **Media & RAM Optimization** | `#446`, `#451`, `#454` | **Done** | Zalo media/link cards + DB self-heal, clipboard paste + 4-channel file send, upgraded NSH `v0.10.1` (lazy WebKitGTK), `<= 320px` thumbnail pipeline, THP disable + scratch trim (`zalo-worker` ~12–13 MiB, `media-worker` ~18 MiB), bundled chime |
| **Wave 1 — UI Polish** | `#456` (`PR #459`) | **Done** | `150ms` motion (`<= 200ms` cap, `reduceMotion()`), iOS frosted glass (`backdropFilter <= 16px`, 0 glass on `<List>` rows), 1,185/1,185 NSH tests |
| **Wave 2 — CLI-First + Thin MCP** | `#457` (`PR #460`) | **Done** | `rsale-cli` 22 groups (`--fields`/`--compact`/`--limit`), `RSALE_*` env priority, thin 16-tool `rsale-mcp` (10 tools at that wave, 16 since `#599`: ~1,211 cl100k tokens), `skills/rsale-cli/SKILL.md` (~290 tokens) |
| **Wave 3 — Docs Standardization** | `#458` | **In Progress** | TablePro-style `README.md` + `README.vi.md`, synchronized active docs, legacy v2/v3/migration archive under `docs/archive/` |

---

## 8. Measured RAM & Latency Benchmarks

| Metric | Measured Result |
|---|---|
| `rsale-zalo-worker` RSS (post-`#454`, THP disabled + scratch trim) | `~12–13 MiB` (`< 20 MiB` RSS / `< 15 MiB` PSS across WS + 1–14 MiB uploads) |
| `rsale-media-worker` RSS (post-`#454`, `<= 320px` thumb cache + scratch trim) | `~18 MiB` |
| Pure-Rul worker cold-start P99 | `0.54 – 9.67 ms` |
| Warm stdio NDJSON round-trip P99 | `<= 0.098 ms` |
| `rsale-daemon` HTTP `POST /v1/rpc` P99 | `0.300 ms` |
| `rsale-cli --help` / `rsale-mcp tools/list` / `SKILL.md` footprint | `1,367 B` (~400 tok) / `5,453 B` (~1,211 cl100k tok) / `2,257 B` (~680 tok) |
| File descriptor & zombie process leaks | `0` FD leaks, `0` zombies |

---

## 9. Toolchain & CI Workflows

- **Pinned toolchain:** Rul `v1.3.1` (Compact `.rul` → `.rl` binary IR), NSH `v0.10.1`, Bun `1.3.11`.
- **CI workflows (100% Rust-free):**
  - [`.github/workflows/nsh-v4-app-no-rust.yml`](../../.github/workflows/nsh-v4-app-no-rust.yml) — cross-platform `rsale-rul-worker` packaging, `nsh check` & headless `nsh test` in `app/`, conformance/lifecycle tests, build-config & capability checks, and `zero-new-rust`.
  - [`.github/workflows/nsh-v4-core.yml`](../../.github/workflows/nsh-v4-core.yml) — `rsale-wa-worker` build/ldd/tests, pure-Rul worker/CLI/backup suites on Ubuntu 24.04 (`libsqlite3 3.45.1`), `secret-guard`, `zero-new-rust`, and `compact_rul_format`.
  - [`.github/workflows/build-deb.yml`](../../.github/workflows/build-deb.yml) — Linux `.deb` (`debian:13`, `ubuntu:24.04`) and Arch/CachyOS `.pkg.tar.zst` packaging with clean-container install verification.
  - [`.github/workflows/heavy-check.yml`](../../.github/workflows/heavy-check.yml) — manual heavy QA/flaky/package checks on GitHub Actions.
  - [`.github/workflows/release.yml`](../../.github/workflows/release.yml) — release preflight & verification.
