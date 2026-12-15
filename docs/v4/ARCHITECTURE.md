# RustSale v4 Architecture (GA)

**Repository:** `creditbird/rustsale` — GA architecture on **`master`** (legacy v3 preserved immutably on `archive/v3-master-2026-12-16` / `archive/v3-master`)
**Stack:** NSH `v0.8.1` TSX (`app/`, `0` lines of Rust) + **11 pure-Rul `v1.3.1` native binaries** (`.rul` text/compact source → `.rl` binary IR) + **2 specialized sidecars** (slim WhatsApp-only `rustsale-engine` + headless Chromium `cloak-runtime`)

---

## 1. Three-Layer Topology

RustSale v4 separates UI rendering, pure-Rul domain workers/services, and the two remaining specialized sidecars into independent OS processes communicating over newline-delimited JSON (NDJSON). Nothing is loaded into the desktop UI process via `dlopen` or an in-process Rust bridge.

```text
+---------------------------------------------------------------------------------+
| Layer 1 — Desktop Shell: app/ (NSH v0.8.1 TSX, 0 lines of Rust)                 |
|   - app/nsh.json has NO "rust" key; `nsh check` & `nsh test -j 1` need no cargo |
|   - Strict capability allowlist: absolute paths under /opt/rustsale-v4/ only    |
|   - Pooled worker client (1 rw writer + N ro readers) + Rul sidecar supervisors |
|   - Isolated local data dir: ~/.local/share/rustsale-v4 (com.rustsale.crm.v4)   |
+---------------------+--------------------------------------+--------------------+
                      | stdio NDJSON                         | stdio NDJSON
                      | (WORKER_PROTOCOL.md)                 | + {"event": ...}
                      v                                      v
+--------------------------------------------+  +---------------------------------+
| Layer 2 — 11 Pure-Rul v1.3.1 Binaries      |  | Layer 3 — 2 Specialized Sidecars|
| (rul-core/**/*.rul, 0 GUI/X11 libs)        |  |                                 |
|   - Core CRM/Inbox/AI: rustsale-rul-worker |  | - rustsale-engine (Rust):       |
|   - Control plane:     rustsale-daemon     |  |     Slimmed to 5 WhatsApp ops + |
|   - Agent/CLI surface: rustsale-mcp,       |  |     background WhatsAppSupervisor|
|                        rustsale-cli        |  |     via whatsapp-rust (-148,024 |
|   - Background jobs:   rustsale-fb-poller, |  |     net Rust LOC in Stage 3;    |
|                rustsale-campaign-scheduler |  |     post-v4 target: `wa-rl`)    |
|   - Channel & domain sidecars:             |  |                                 |
|       rustsale-zalo-worker (zca-rl)        |  | - cloak-runtime (Bun/Chromium): |
|       rustsale-license-worker              |  |     Headless Chromium driver    |
|       rustsale-util-worker                 |  |     for Google Maps scraping    |
|       rustsale-scraper-worker              |  +---------------------------------+
|       rustsale-media-worker                |
+--------------------------------------------+
```

In **Headless Server Mode** (§5), Layer 1 is omitted entirely: `rustsale-daemon` acts as the 24/7 supervisor and loopback HTTP/MCP control plane (`127.0.0.1:8787`), driving Layer 2 and Layer 3 directly inside a rootless Podman container with zero GUI libraries.

---

## 2. Process Isolation, Data Boundaries & NDJSON Protocol

### 2.1 Isolated Data Directory

- **Desktop:** `app/nsh.json` pins `"id": "com.rustsale.crm.v4"`, `"singleInstance": true`, and `"dataDir": "${homeDir}/.local/share/rustsale-v4"`. Application state, SQLite WAL files (`rustsale.db`, `administrative-catalog/catalog.db`), spools (`attachment-spool/`, `attachments-spool/`, `import-spool/`, `qr-spool/`, `exports/`), and vault state never collide with legacy v3 data paths.
- **Headless / Server:** Data location is supplied via `--data-dir` / `RUSTSALE_DATA_DIR` (container default: `/data`, dedicated host volume `~/.local/share/rustsale-headless`), enforced to mode `0700` with `0600` files (`rustsale.db`, `local-api-clients.json`, `audit.jsonl`, `secrets/*`).

### 2.2 Process & Capability Boundaries

- **Absolute packaged paths only:** Both `app/` (`app/worker/locate.ts`, `app/sidecars/rulSidecar.ts`) and `rustsale-daemon` invoke child binaries by absolute path under `/opt/rustsale-v4/` (or explicit test/env overrides) and never search `PATH`. `scripts/v4/nsh-capabilities` statically verifies every `process.execute` grant in `app/nsh.json`.
- **Crash isolation & recovery:** Every worker/sidecar runs as a separate child process. If a child exits or traps, pending requests fail with `WORKER_EXITED`, the supervisor respawns the child with bounded restart budgets, and `rustsale-rul-worker` clients reopen their SQLite handles.
- **Opaque generational DB handles:** `rustsale-rul-worker` issues 53-bit opaque handles (`salt << 33 | generation << 4 | slot`, max 16 open DBs per worker, `SQLITE_OPEN_NOFOLLOW`, relative path containment inside `dataDir`), preventing ABA aliasing across closes or restarts.
- **SQLite WAL pooling:** The desktop pool runs 1 `rw` writer worker for all `effect` operations plus N `ro` reader workers for `read` operations, scaling read concurrency without cross-process lock contention.

### 2.3 NDJSON Protocol Limits (`WORKER_PROTOCOL.md`)

All stdio workers share the wire framing and safety rules defined in [WORKER_PROTOCOL.md](WORKER_PROTOCOL.md):

| Rule / Limit | Value | Enforcement |
|---|---|---|
| Request JSON parser limit | `524,288 B` (`512 KiB`) | Worker returns `-100`; client refuses `> 512 KiB` (`REQUEST_TOO_LARGE`) |
| Request line buffer | `1,048,576 B` (`1 MiB`) | Worker returns `-106` and stays alive |
| Reply payload cap | `1,000,000 B` (`~1 MB`) | Worker returns `-102`; timelines stop at `700,000 B` page budget with `nextCursor` |
| Binary payloads (media, QR, imports) | **File path only** | Passed via spool files under `dataDir`; no inline base64 over worker NDJSON |
| List queries | **Cursor-paged** | Never fetch unbounded tables; batched ops avoid N+1 calls per render |
| Operation grouping | `read` vs `effect` | Read-only ops vs state/external side-effect ops (deny-by-default as `effect`) |
| Async notifications | `{"event":"<name>","data":...}` | Unsolicited lines for QR login, campaign/import/scraper progress, and channel state |

---

## 3. Binary & Sidecar Inventory (11 Pure-Rul + 2 Sidecars)

### 3.1 Pure-Rul `v1.3.1` Binaries (11)

All 11 binaries are compiled from `rul-core/**/*.rul` with Rul `v1.3.1` stdlib modules (`io`, `json_tape`, `base64`, `sha256`, `tls`, `http_client`, `ws_frame`, `sqlite_stmt`) plus three vendored RFC stdlib modules in `rul-core/vendor/stdlib/{csv,zip,smtp}.rul`. Every binary links zero GUI/X11 libraries (`libc`, plus only the required minimal system libraries such as `libsqlite3`, `libssl`/`libcrypto`, or `zlib1g`).

| # | Binary | Source & Build Script | Role & Operations |
|---|---|---|---|
| 1 | `rustsale-rul-worker` | `rul-core/src/rustsale_worker.rul`<br>`scripts/v4/build-rul-worker.sh` | SQLite WAL CRM, leads/deals/categories, inbox & timeline queries, templates, campaigns, spool queue, conversation normalizer, `CAP_NONE` AI rule engine |
| 2 | `rustsale-daemon` | `rul-core/daemon/*.rul`<br>`scripts/v4/build-rul-daemon.sh` | 24/7 headless HTTP control plane (`127.0.0.1:8787`: `GET /healthz`, `POST /v1/rpc`, `POST /mcp`), child process supervisor, Bearer SHA-256 auth (5 scopes), sliding-window rate limiter, `audit.jsonl`, 5s campaign tick |
| 3 | `rustsale-mcp` | `rul-core/mcp/*.rul`<br>`scripts/v4/build-rul-mcp.sh` | Standalone 10-tool MCP server (`2025-06-18`) supporting `--stdio` (direct agent integration, no Node/Bun proxy) and Streamable HTTP `--http` |
| 4 | `rustsale-cli` | `rul-core/cli/*.rul`<br>`scripts/v4/build-rul-cli.sh` | JSON-first CLI (`rustsale` / `rustsale-cli`) with 15 command groups (`serve`, `status`, `token`, `auth`, `inbox`, `chat`, `leads`, `categories`, `contacts`, `deals`, `campaigns`, `templates`, `outreach`, `maps`, `ai`) and pure-Rul ASCII QR rendering |
| 5 | `rustsale-fb-poller` | `rul-core/facebook/*.rul`<br>`scripts/v4/build-rul-fb-poller.sh` | Standalone Facebook Comment Automation poller (`--once` / `--loop`) with AES-256-GCM vault decryption, TLS Graph API calls, and clean `signalfd` shutdown |
| 6 | `rustsale-campaign-scheduler` | `rul-core/campaigns/*.rul`<br>`scripts/v4/build-rul-campaign-scheduler.sh` | Unified multi-step campaign scheduler (`--claim` / `--complete`) over SQLite WAL with stale-claim recovery |
| 7 | `rustsale-zalo-worker` | `rul-core/zalo/*.rul`, `rul-core/zalo/vendor/zca_*.rul`<br>`scripts/v4/build-rul-zalo-worker.sh` | 100% pure-Rul Zalo worker built on `zca-rl` (QR login, session persistence, WebSocket listener, messaging, group/member APIs, friend requests) |
| 8 | `rustsale-license-worker` | `rul-core/common/secret_vault.rul`, `rul-core/license/*.rul`<br>`scripts/v4/build-rul-license-worker.sh` | `secret_vault` (keyring/env/file), 10 `license.*` ops, compile-time fail-closed baked Supabase auth/billing, and 3s monotonic payment polling loop |
| 9 | `rustsale-util-worker` | `rul-core/util/*.rul`, `rul-core/vendor/stdlib/{csv,zip,smtp}.rul`<br>`scripts/v4/build-rul-util-worker.sh` | `util.hardwareId`, `.xlsx`/`.csv` lead import (`importLeads.{inspectFile,execute,discardFile}` — `.xls` 1997 retired), `templates.testSmtpConnection`, `campaigns.sendEmailOutreach` |
| 10 | `rustsale-scraper-worker` | `rul-core/scraper/*.rul`, `rul-core/vendor/stdlib/zip.rul`<br>`scripts/v4/build-rul-scraper-worker.sh` | 3 NET-1 ops (`facebook.discoverPages`, `facebook.saveAccount`, `catalog.loadCountry`) with SSRF guard + 12 Google Maps & Bounds supervisor ops (`googleMaps.*`, `googleMapsMore.*`) |
| 11 | `rustsale-media-worker` | `rul-core/media/*.rul`, `rul-core/vendor/stdlib/smtp.rul`<br>`scripts/v4/build-rul-media-worker.sh` | 5 `attachments-spool` & QR PNG ops (ISO-18004 pure-Rul encoder) + 6 outbox ops (`sendMessage`, `sendBatch`, `startDirect`, `forwardMessage`, `messageReactions`, `importGroupMembers` across FB/Email/WA) |

### 3.2 Specialized Sidecars (2)

| # | Binary | Source | Role & Scope |
|---|---|---|---|
| 12 | `rustsale-engine` | `crates/rustsale-engine` (17 `.rs`) + slim `crates/rustsale-core` (40 `.rs`) | Slim WhatsApp-only sidecar implementing **5 ops** (`campaigns.startWhatsappCampaign`, `conversationNetwork.startWhatsappQr`, `conversationNetwork.cancelWhatsappQr`, `conversationNetwork.whatsappQrImage`, `conversationNetwork.disconnectWhatsappAccount`) + background `WhatsAppSupervisor` over `whatsapp-rust`. Post-v4 target: replace with pure-Rul `wa-rl`. |
| 13 | `cloak-runtime` | `sidecars/cloak-runtime` (`bun run build:cloak-runtime`) | Standalone compiled Chromium automation sidecar driven by `rustsale-scraper-worker` for headless Google Maps scraping. |

---

## 4. Security Architecture & Hardening Controls

1. **SSRF Protection (IPv4, IPv6 & IPv4-Mapped IPv6):**
   - `rustsale-scraper-worker` (`rul-core/scraper/net1.rul`) and `rustsale-media-worker` (`rul-core/media/media_spool.rul`) enforce HTTPS-only production host allowlists (`graph.facebook.com`, `download.geonames.org`, `nominatim.openstreetmap.org`, etc.) and validate resolved socket addresses before connecting, blocking loopback, RFC 1918 private, link-local/cloud metadata (`169.254.0.0/16`, `fe80::/10`), ULA (`fc00::/7`), unspecified, and IPv4-mapped IPv6 (`::ffff:0:0/96`) destinations.
2. **Spool Containment (`O_NOFOLLOW`, `0700`/`0600`, Size Caps):**
   - File staging, attachment downloads, lead imports, QR PNG output, and audit/secret writes use `O_NOFOLLOW` + `fstat` regular-file verification, strict directory (`0700`) and file (`0600`) modes, and bounded file sizes (`<= 25 MiB` media spool, `<= 32 MiB` lead import, `<= 10 MiB` & `<= 24 MP` daemon image send, `<= 8 MiB` attachment read). Failed operations and startup sweeps unlink stale spool files (RAII cleanup).
3. **Compile-Time Fail-Closed Supabase Baking (`rustsale-license-worker`):**
   - `scripts/v4/build-rul-license-worker.sh` validates `RUSTSALE_SUPABASE_URL` / `RUSTSALE_SUPABASE_ANON_KEY` (or `VITE_*` equivalents) at build time: both must be set together when baking, length `<= 2000 B`, zero whitespace/control characters, zero placeholder markers, non-`sb_secret_` key check, and HTTPS required for all non-loopback hosts. Values are baked into a temporary module outside the repo and never echoed to logs.
4. **Secret Vault, SMTP Zeroization & Redaction:**
   - `rul-core/common/secret_vault.rul` supports three backends: OS `keyring` (`secret-tool` via stdin pipe), `env` (`RUSTSALE_SECRET_<UPPER>`), and `file` (`<secrets_dir>/<name>.secret`, `0700`/`0600`, atomic write, `O_NOFOLLOW`, 64 KiB cap, strict `[a-z0-9_-]{1..64}` names).
   - `rustsale-util-worker` (`rul-core/util/smtp_outreach.rul`) calls `smtp::zero_secrets()` after every SMTP exchange, zeroizes local credential buffers, and scrubs all password variants from error payloads (`<redacted>`).
   - `rustsale-daemon` stores only SHA-256 hashes of Bearer tokens in `local-api-clients.json`, verifies them in constant time, and never writes raw tokens or secrets to `audit.jsonl`.
5. **Legacy `.xls` (Excel 1997–2003) Retirement:**
   - `rustsale-util-worker` (`rul-core/util/xlsx_import.rul`) accepts only `.xlsx` (parsed via vendored `zip.rul` + pure-Rul OOXML) and `.csv` (parsed via vendored `csv.rul`). Binary `.xls` (BIFF) files are explicitly rejected with a user-facing error and immediate spool unlink, eliminating legacy binary spreadsheet attack surface.
6. **Zero-New-Rust Policy & CI Guard:**
   - `scripts/v4/check-zero-new-rust.sh` enforces in CI that no PR adds new `.rs` files, edits retired codegen, creates new `Cargo.toml` manifests, or introduces new Rust dependencies.

---

## 5. Headless Server & Container Mode

Headless Server Mode delivers the full CRM, messaging, campaign, scraping, and AI-agent backend without a desktop environment.

- **Container Image (`packaging/container/Containerfile.headless`):**
  - Base: `debian:13-slim` with only minimal headless runtime packages (`chromium`, `libsqlite3-0`, `libssl3`, `zlib1g`, `ca-certificates`, `curl`, `socat`, `tini`).
  - Bundles all **13 headless binaries** (11 pure-Rul + `rustsale-engine` + `cloak-runtime`) under `/opt/rustsale-v4/` with `/usr/bin/*` symlinks.
  - Enforces two build-time gates: `dpkg` check proving **0** GTK4/WebKitGTK/X11/Wayland packages, and ELF + `ldd` check proving every binary has zero missing libraries and zero GUI/X11 links.
  - Runs rootless (`UID/GID 1000`, `--userns=keep-id`, `umask 0077`, `--read-only`, `--cap-drop=ALL`, `no-new-privileges:true`) under `tini -g` with `rustsale-fb-poller --loop` alongside `rustsale-daemon`.
- **Control Plane (`rustsale-daemon`):**
  - Binds strictly to `127.0.0.1:8787` (host publishing via `127.0.0.1:8787:8787` only; remote access terminates at TLS reverse proxy / tunnel).
  - Exposes `GET /healthz`, `POST /v1/rpc` (10 `daemon.*` composite ops + allowlisted forwarding to supervised workers/engine, 5 Bearer scopes: `inbox`, `timeline`, `read`, `crm_write`, `send`, sliding-window send/image rate limits with `429 Retry-After`, `0600` `audit.jsonl`), and in-process `POST /mcp` (`2025-06-18`, strict loopback `Origin` guard).
- **MCP & CLI Surfaces:**
  - `rustsale-mcp` exposes the 10 front-line agent tools (`inbox_unread`, `read_timeline`, `read_attachment`, `mark_read`, `send_message`, `send_image`, `leads_search`, `lead_upsert`, `deal_upsert`, `ai_proposals`) over `--stdio` or `--http`.
  - `rustsale-cli` (`rustsale`) provides scriptable JSON-first management across 15 command groups, Bearer token creation/revocation (`rustsale token create|list|revoke`), and terminal ASCII QR login (`rustsale auth zalo-qr|whatsapp-qr`).
- **Deployment Unit:** Rootless systemd Quadlet template at [`packaging/container/rustsale-headless.container`](../../packaging/container/rustsale-headless.container); operational guide at [`packaging/container/README.md`](../../packaging/container/README.md).

---

## 6. Four-Stage Delivery Status (Epic `#131`) & Post-v4 Roadmap

| Stage | Issues / PRs | Status | Outcome |
|---|---|---|---|
| **Stage 1** | `#376` (PR `#382`, `1cfc544`) | **Done** | 100% source migration to Rul `v1.3.1` `.rul` syntax, synced `zca-rl` & `Cargo.lock` (`0` new Rust), Linux `0.1.0-7` packaging green across 3 distros |
| **Stage 2** | `#377`, `#378`, `#379` | **Done** | Implemented and verified RFC-compliant pure-Rul stdlib modules (`csv.rul`, `zip.rul`, `smtp.rul`), vendored in `rul-core/vendor/stdlib/` |
| **Stage 3** | `#380` (PR `#383`, `349f0dc`) | **Done** | Migrated all 6 non-WA clusters to 4 modular pure-Rul `v1.3.1` sidecars (`license`, `util`, `scraper`, `media`), wired into `app/` & `rustsale-daemon` (11 Rul binaries total), cut `-148,024` net Rust LOC (`Cargo.lock` 547 → 286), retired `.xls` 1997, slimmed `rustsale-engine` to 5 WA ops, bumped `0.1.0-8` |
| **Stage 4** | `#381` | **Done** | GA cutover to `master`, immutable v3 archive (`archive/v3-master-2026-12-16` / `archive/v3-master`), removed `src-tauri/` (`-3,312` Rust LOC / `18` `.rs` files; `-151,336` net Rust LOC total across Stages 3–4), ported `#144` (`6f424ec`) to the pure-Rul scraper, dropped `nsh-v3-gates.yml`, bumped release to **`0.1.0-9`**, and updated GA `README.md` & `docs/v4/ARCHITECTURE.md` |
| **Post-v4** | Future | **Planned** | Replace the sole remaining Rust messaging dependency (`whatsapp-rust` in `rustsale-engine`) with a pure-Rul **`wa-rl`** library |

---

## 7. Measured QA Performance Benchmarks

Verified by Alice QA (5-tier QA + Security 153/153 + Performance suite, commit `abe6578`):

| Metric | Measured Result |
|---|---|
| Pure-Rul worker cold-start P99 | `0.54 – 9.67 ms` |
| Warm stdio NDJSON round-trip P99 | `<= 0.098 ms` |
| `rustsale-daemon` HTTP `POST /v1/rpc` P99 | `0.300 ms` |
| File descriptor & zombie process leaks | `0` FD leaks, `0` zombies |

---

## 8. Toolchain & CI Workflows

- **Pinned toolchain:** Rul `v1.3.1` (`.rul` text/compact source, `.rl` binary IR), NSH `v0.8.1`, Bun `1.3.11`.
- **CI workflows:**
  - `.github/workflows/nsh-v4-app-no-rust.yml` — builds `rustsale-rul-worker`, runs `nsh check` & headless `nsh test -j 1` in `app/` without Cargo, conformance/lifecycle tests, build-config & capability checks, and `zero-new-rust` guard.
  - `.github/workflows/nsh-v4-core.yml` — core checks, secret guards, pure-Rul worker validation, and `zero-new-rust` guard.
  - `.github/workflows/build-deb.yml` — packages Linux `.deb` (`debian:13`, `ubuntu:24.04`) and Arch/CachyOS `.pkg.tar.zst` with clean-container install + smoke checks.
  - `.github/workflows/heavy-check.yml` — manual heavy verification runs on GitHub Actions.
