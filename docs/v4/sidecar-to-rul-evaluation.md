# Evaluation: Porting Remaining Rust Sidecars to Rul (RS-V4 #251)

**Date:** 2026-12-13  
**Baseline:** `v4/main @ f359a05` (post Engine Train 1 `#322` and `media_spool` `#326`; `rustsale-engine` complete at **59 protocol ops**)  
**Rul toolchain evaluated:** `rul v1.2.0` GA (`git+https://github.com/rul-lang/rul?tag=v1.2.0#ca578a4`)  
**Issue:** `creditbird/rustsale#251`

---

## 1. Executive Summary & 80/20 Verdict

RustSale v4's Phase 2 split (`docs/v4/ARCHITECTURE.md`) already moved the high-frequency CRM/database/business-logic core into the pure-Rul worker (`rustsale-rul-worker`, `100,563` lines of generated `.rls`, `0` Cargo dependency in the app build, inbox `P99` `27–32 ms` on 10k conversations). What remains in Rust is a single, isolated, separately built engine sidecar (`crates/rustsale-engine`: `10,422` prod LOC / `8,731` unit-test LOC / `1,814` integration-test LOC) exposing **59 NDJSON ops** (`ping` + `engine.info` + **57 domain ops** across 8 modules) over the same `WORKER_PROTOCOL.md` stdio contract, plus the browser sidecar (`cloak-runtime`).

**Verdict (80/20 rule):**

- **KEEP IN `rustsale-engine` (Rust): 7 of 8 domain modules (54 of 57 domain ops) permanently / long-term.** Every one of the three areas flagged in `#251` — **WhatsApp (`whatsapp_ops`)**, **XLSX/SMTP (`util_smtp_xlsx`)**, and **image/QR/keyring (`media_spool`, `license`, `SecretStore`)** — as well as **Zalo**, **Google Maps CDP scraper**, and **live outbox dispatch** sits directly on an OS, cryptography, TLS/WebSocket supervision, binary format parsing, or memory-safety security boundary that Rul v1.2.0 GA does not cover natively.
- **CONDITIONAL CANDIDATE FOR RUL (Revisit in Phase 3+ only after upstream `rul-lang/rul` prerequisites land): 1 module (`net1`, 3 ops).** `net1` does not justify porting under Rul v1.2.0 today because it depends on `SecretStore`/AES-GCM token vaulting and streaming multi-MiB ZIP decompression. (`googleMapsMore.planGrid`, `114` prod LOC, is noted only as a pure-compute slice and remains grouped inside the 12 `scraper_ops` ops counted in the 54-op Rust keep set because detaching it from the other 11 `googleMaps*` ops has negligible ROI.)
- **Immediate `GO` sidecars under Rul v1.2.0: 0.** Per `#251` ("follow-up issues per sidecar marked go"), no porting issues are opened now; explicit upstream re-evaluation triggers are defined in §5.

Keeping `rustsale-engine` as the thin, audited Rust boundary for OS/TLS/crypto/media/protocol I/O preserves **100% Rust-free NSH TSX builds (`#190`)** while avoiding an estimated **6–12+ engineer-months** of high-risk cryptography, protocol, and binary-parser reimplementation in Rul.

---

## 2. Quantitative Inventory of `rustsale-engine` (`v4/main @ f359a05`)

All counts below are measured directly on `v4/main @ f359a05`.

### 2.1 Engine Modules & Underlying Core Subsystems

| Engine Module (`crates/rustsale-engine/src/`) | Ops | Engine LOC (Prod / Test) | Backing `rustsale-core` / Vendor LOC | External Crates & OS/TLS/Media/Async Boundaries |
| --- | ---: | ---: | ---: | --- |
| `_transport_core` (`cli`, `core_host`, `dispatch`, `frame`, `lock`, `main`, `outbox`, `proto`, `transport`) | 2 (`ping`, `engine.info`) | 1,454 / 741 | `data_perms.rs` (239) | `fs2` (`engine.lock`), `tokio` 4-worker runtime, `rustls` crypto provider, `SecretStore` process init, multiplexed async stdio framing |
| `license` | 10 | 2,426 / 2,008 | `secret_store.rs` (572) | `keyring 2.3` (Linux Secret Service / macOS Keychain / Windows Credential Manager), `reqwest` (`rustls-tls`) Supabase Auth + VietQR HTTPS, background payment polling tasks |
| `net1` | 3 | 1,019 / 511 | `facebook/` (8,713), `administrative_catalog/` (2,664) | `reqwest` (`rustls-tls`) Facebook Graph API + GeoNames multi-MiB streaming download, `zip 9.0.5` (`deflate-flate2`), `aes-gcm` + `SecretStore` token vault |
| `outbox_ops` | 5 | 327 / 551 | `conversation/commands.rs` (1,703) | Live `ConversationState` connection-status check, staged media promotion, in-process `notify_outbox()` wakeup to Zalo/WhatsApp/Facebook supervisors |
| `scraper_ops` | 12 | 604 / 1,961 | `google_maps_jobs/` (14,311) | `cdp-lite 0.1` Chrome DevTools Protocol WebSocket driving `cloak-runtime` child process, `scraper 0.23` HTML parser, concurrent `reqwest` email enrichment |
| `whatsapp_ops` | 5 | 401 / 722 | `conversation/whatsapp/` (11,800) + `whatsapp-rust =0.7.0` + `vendor/whatsapp-rust-sqlite-storage` | Signal/Noise_XX protocol, Protobuf, E2EE media encryption/decryption, persistent multi-device WebSocket supervisor, SQLite session store |
| `util_smtp_xlsx` | 6 | 1,043 / 947 | `lead_importer/` (3,716), `campaign/` (5,411) | `calamine 0.39` (streaming `.xlsx`/`.xlsb`, eager `.xls`/`.ods`), `csv 1.3`, `zip 9.0.5`, `lettre 0.11` (`tokio1-native-tls` STARTTLS/SMTPS pooling, host OpenSSL), `symlink_metadata` + `libc` `O_NOFOLLOW \| O_NONBLOCK` `import-spool` (32 MiB cap, `0700`/`0600`), OS hardware ID |
| `zalo_ops` | 11 | 1,914 / 542 | `conversation/zalo/` (10,385) + `crates/zca-rs` (14,000) | Reverse-engineered Zalo Web protocol, AES/custom cipher, cookie jar & session persistence, persistent WebSocket listener, QR spool (`0700`/`0600`), secret redactor |
| `media_spool` | 5 | 1,234 / 748 | `conversation/staging.rs` (484); `local_api/` (4,691 — separate `#82` `send_image` parity port adds 24 MP / 256 MiB decode ceiling + `openat2`, not in `rustsale-engine`) | `image 0.25` (PNG/JPEG/WebP/GIF), `qrcode 0.14.1`, `infer 0.16`, `sha2 0.10`, `symlink_metadata` + `libc` `O_NOFOLLOW \| O_NONBLOCK` (`OpenOptionsExt::custom_flags`), `0700`/`0600` atomic spool (`attachment-spool` 25 MiB cap, `qr-spool`), zero base64 over NDJSON |
| **Total (`rustsale-engine`)** | **59** | **10,422 / 8,731** (+1,814 integ. tests) | **~64,700+ LOC** (plus external protocol crates) | Single cached Rust binary built only when engine/core paths change |

*Note: External crates listed above that are not direct dependencies in `crates/rustsale-engine/Cargo.toml` (e.g., `keyring`, `aes-gcm`, `whatsapp-rust`, `calamine`, `csv`, `cdp-lite`, `scraper`, `infer`) are pulled transitively via `rustsale-core`.*

### 2.2 Complete Op Count Breakdown (59 Protocol Ops)

- **Built-in (2):** `ping` (reader-thread transport fast path), `engine.info` (`Read`/`Fast`).
- **`license` (10):** `license.status`, `license.refresh`, `license.plans`, `license.paymentStatus`, `license.signIn`, `license.register`, `license.signOut`, `license.revokeDevice`, `license.createPayment`, `license.stopPaymentPolling`.
- **`net1` (3):** `facebook.discoverPages`, `facebook.saveAccount`, `catalog.loadCountry`.
- **`outbox_ops` (5):** `conversationActions.sendMessage`, `conversationActions.sendBatch`, `conversationNetwork.startDirect`, `conversationNetwork.forwardMessage`, `conversationNetwork.importGroupMembers`.
- **`scraper_ops` (12):** `googleMaps.runtimeStatus`, `googleMaps.createJob`, `googleMaps.pauseJob`, `googleMaps.resumeJob`, `googleMaps.cancelJob`, `googleMapsMore.prepareRuntime`, `googleMapsMore.retryFailedUnits`, `googleMapsMore.retryEmailEnrichment`, `googleMapsMore.resolveBounds`, `googleMapsMore.geocodeBbox`, `googleMapsMore.planGrid`, `googleMaps.resultsPage`.
- **`whatsapp_ops` (5):** `campaigns.startWhatsappCampaign`, `conversationNetwork.startWhatsappQr`, `conversationNetwork.cancelWhatsappQr`, `conversationNetwork.whatsappQrImage`, `conversationNetwork.disconnectWhatsappAccount`.
- **`util_smtp_xlsx` (6):** `util.hardwareId`, `importLeads.inspectFile`, `importLeads.execute`, `importLeads.discardFile`, `templates.testSmtpConnection`, `campaigns.sendEmailOutreach`.
- **`zalo_ops` (11):** `campaigns.startZaloOutreach`, `conversationNetwork.searchStickers`, `conversationNetwork.stickerDetail`, `conversationNetwork.recallMessage`, `conversationNetwork.setReaction`, `conversationNetwork.deepScanGroupMembers`, `conversationNetwork.syncZaloGroupHistory`, `zalo.startQrLogin`, `zalo.deleteSession`, `zalo.verifySession`, `zalo.reconnect`.
- **`media_spool` (5):** `conversationNetwork.stageAttachmentPaths`, `conversationNetwork.discardStagedAttachment`, `conversationNetwork.downloadAttachment`, `conversationNetwork.stagedAttachmentInfo`, `conversationNetwork.whatsappQrPngPath`.

---

## 3. Rul v1.2.0 GA Capability & FFI Analysis

Verified directly against the pinned `rul v1.2.0` (`ca578a4`) stdlib (`11` modules, `18,428` lines) and `rul-core/` (`rustsale_worker.rls`, `100,563` lines):

### 3.1 What Rul v1.2.0 GA Covers Well

| Stdlib Module | Lines | Capability | Verified Scope & Limits |
| --- | ---: | --- | --- |
| `sqlite.rls` | 413 | `FFI\|DIVERGE` | Parameterized `libsqlite3.so.0` FFI (`open_v2`, `prepare_v2`, `bind_*`, `step`, `busy_timeout`). Proven in production for `rustsale-rul-worker` (`P99` 27–32 ms). |
| `json_tape.rls`, `hashmap.rls`, `vec.rls`, `slab.rls`, `string.rls` | 7,217 | `CAP_NONE` | Deterministic, zero-copy AOT compute over bounded plain regions (`lo=0`); ideal for CRM CRUD, filtering, normalization, and `CAP_NONE` AI rules. |
| `io.rls` | 357 | `STDIO\|DIVERGE` | Partial-write-safe stdio (`write_all`) and errno formatting for NDJSON worker framing. |
| `http.rls`, `http_client.rls` | 8,221 | `CAP_NONE` | Pure-Rul HTTP/1.1 serializer + incremental chunked parser. Hard region limits: `HTTPC_MAX_BYTES = 4 MiB`, `HTTPC_MAX_BODY = 512 KiB`. Codec only (no DNS, TCP socket I/O, HTTP/2, redirects, cookies, or streaming >4 MiB). |
| `ws_frame.rls` | 898 | `CAP_NONE` | RFC 6455 frame encoder/decoder & XOR masker. Hard region limits: `WS_MAX_BYTES = 4 MiB`, `WS_MAX_PAYLOAD = 512 KiB`. Codec only (no socket driver, keepalive, or reconnect supervisor). |
| `tls.rls` | 1,322 | `FFI\|DIVERGE` | OpenSSL 3 Memory BIO wrapper bound to external `libssl.so.3` / `libcrypto.so.3` (`TLS_BUF_MAX = 1 MiB`, `MAX_SESS = 32`). Decoupled from sockets; requires caller-provided socket pump and host OpenSSL 3 shared libraries across Linux/macOS/Windows. |

### 3.2 Structural Gaps Between Rul v1.2.0 GA and Sidecar Requirements

1. **No async supervisor / concurrent I/O runtime:** Rul v1.2 targets deterministic, bounded request/reply handlers and `TaskSpawn` pools — not long-lived, multi-channel Tokio supervision (WhatsApp reconnect loops, Zalo WebSocket listeners, CDP browser orchestration, VietQR payment polling, campaign throttlers, and `notify_outbox()` wakeups).
2. **No cryptographic / closed-protocol stack:** Rul stdlib has no Curve25519, XEdDSA, Noise_XX, Signal Double Ratchet, HKDF, AES-GCM, or Protobuf runtime (`whatsapp-rust`), nor Zalo's proprietary encryption/cookie flow (`zca-rs`), nor SMTP STARTTLS/SASL/MIME state machine (`lettre`).
3. **No OS credential store or desktop/system integration:** No FFI wrappers for Linux Secret Service (D-Bus `org.freedesktop.secrets`), macOS Security Framework Keychain, Windows Credential Manager/DPAPI (`keyring 2.3`), or cross-OS hardware fingerprinting (`util.hardwareId`).
4. **No streaming archive or spreadsheet parsers:** `http_client.rls` (`512 KiB` body cap) and lack of `zlib`/`deflate`, ZIP directory/zip-bomb checks, XML streaming, and OLE2/BIFF8 parsers block both GeoNames ZIP loading (`catalog.loadCountry`) and `.xlsx`/`.xls`/`.ods` lead import (`calamine` + `zip`, up to 32 MiB).
5. **No bounded raster image decoder or QR generator:** Decoding untrusted user/channel images safely requires header-first dimension checks, a **24 MP pixel cap**, and a **256 MiB decoded-memory ceiling** (decompression-bomb defense from `#101` / `#82`), plus Reed-Solomon Version 1–40 QR PNG encoding (`qrcode` + `image`). None exists in Rul stdlib; wrapping `libpng`/`libjpeg-turbo`/`libwebp` via raw C FFI in `.rls` would reintroduce C memory-safety vulnerabilities (`CVE` surface) that Rust's safe `image` crate avoids.
6. **No fd-level filesystem containment primitives:** Hardening `import-spool`, `attachment-spool`, and `qr-spool` in `rustsale-engine` relies on `symlink_metadata` + `O_NOFOLLOW | O_NONBLOCK` via safe `OpenOptionsExt::custom_flags` (`media_spool/containment.rs:504,560`, `util_smtp_xlsx/import.rs:305`), `fstat` regular-file verification (blocking FIFOs/devices/symlinks), `fchmod(0600)`, atomic `O_CREAT | O_EXCL` + `rename`, and `flock` (`engine.lock`); `openat2(RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH)` belongs to the `send_image` parity port (`#82`, `rustsale-core/local_api`). Writing portable raw `libc` syscall FFI in Rul offers zero safety or velocity advantage over Rust's `#![forbid(unsafe_code)]` implementation in `rustsale-engine`.
7. **External OpenSSL 3 dynamic-linking risk (`tls.rls`):** In `rustsale-engine`, HTTP/HTTPS (`reqwest` in `net1`, `license`, `scraper_ops`) uses statically embedded `rustls` (`rustls-tls`, zero host `libssl.so.3` drift on HTTPS), while SMTP (`lettre` in `util_smtp_xlsx`, `crates/rustsale-engine/Cargo.toml:25`) currently enables `tokio1-native-tls` and links `native-tls` (host OpenSSL). Adopting `tls.rls` would therefore introduce host OpenSSL 3 ABI/distribution coupling onto the `net1` HTTPS path (unchanged downside for `net1`, weaker argument for SMTP today). *(Note: switching `lettre` to `tokio1-rustls-tls` to remove the host OpenSSL dependency from the engine binary is an independent task outside the scope of `#251`.)*

---

## 4. Per-Sidecar Evaluation & Decision Matrix

### 4.1 Focus Areas Explicitly Named in Issue `#251`

#### A. WhatsApp Sidecar (`whatsapp_ops` + `whatsapp-rust`)
- **Current footprint:** `401` prod LOC in `whatsapp_ops` + `11,800` LOC in `rustsale-core/src/conversation/whatsapp/` + `whatsapp-rust =0.7.0` + patched `vendor/whatsapp-rust-sqlite-storage` (`RUSTSEC-2026-0459`).
- **Rul v1.2 coverage:** Only raw RFC 6455 frame codec (`ws_frame.rls`, 512 KiB cap) and Memory-BIO TLS (`tls.rls`, 1 MiB cap) + SQLite FFI (`sqlite.rls`).
- **Gaps:** Entire Signal Protocol (Noise_XX handshake, X25519/Ed25519, Double Ratchet, Sender Keys for groups), WhatsApp Binary XML node codec, Protobuf message schema, HKDF/AES-CBC/HMAC media encryption & re-upload, persistent reconnect supervisor.
- **Estimated effort to port:** **6–12+ engineer-months** plus perpetual upstream protocol maintenance whenever WhatsApp rotates Web protocol versions.
- **Recommendation:** **KEEP IN `rustsale-engine` (Rust) — Permanent.**

#### B. XLSX Import/Export & SMTP (`util_smtp_xlsx` + `lead_importer` + `lettre`)
- **Current footprint:** `1,043` prod LOC in `util_smtp_xlsx` (`import.rs`, `smtp.rs`, `hardware.rs`) + `3,716` LOC in `lead_importer` + `calamine 0.39`, `csv 1.3`, `zip 9.0.5`, `lettre 0.11`.
- **Rul v1.2 coverage:** `sqlite.rls` (DB insert) + `json_tape.rls` + `string.rls`; pure CSV parsing is feasible (`perf/v0_7_exit/csv_kernel.rls` exists as a benchmark), and `tls.rls` provides raw Memory BIOs.
- **Gaps:** Streaming `deflate`/ZIP with zip-bomb caps, OOXML XML streaming (`.xlsx`), binary BIFF8/OLE2 (`.xls`), `.xlsb`/`.ods`, full RFC 4180 CSV dialect/encoding detection, SMTP STARTTLS/SMTPS/SASL/MIME builder & connection pooling, `O_NOFOLLOW | O_NONBLOCK` `import-spool` PII containment (`0700`/`0600`, 32 MiB cap, RAII unlink).
- **Estimated effort to port:** **3–5 engineer-months** (and would either drop `.xls`/`.ods`/`.xlsb` support or wrap C libraries via FFI, increasing CVE surface).
- **Recommendation:** **KEEP IN `rustsale-engine` (Rust) — Long-Term.** (CSV-only lead normalization rules can remain shared with `rul-core`, while binary spreadsheet parsing, spool containment, and SMTP TLS stay in Rust.)

#### C. Image Processing, QR Rendering & OS Keyring (`media_spool` + `SecretStore` + `license`)
- **Current footprint:** `1,234` prod LOC in `media_spool` + `2,426` prod LOC in `license` + `572` LOC in `secret_store.rs` + `484` LOC in `staging.rs` + `4,691` LOC in `local_api/` (where the separate `#82` parity port of `send_image` adds 24 MP / 256 MiB decode ceiling + `openat2`).
- **Rul v1.2 coverage:** `json_tape.rls` and `sqlite.rls` only (metadata lookup).
- **Gaps:** Memory-safe PNG/JPEG/WebP/GIF decoding with decompression-bomb limits (24 MP / 256 MiB), QR Version 1–40 Reed-Solomon PNG rendering (`qrcode`), OS Secret Service / Keychain / DPAPI bindings (`keyring 2.3`), `symlink_metadata` + `O_NOFOLLOW | O_NONBLOCK` (`rustsale-engine`) and `openat2` (`rustsale-core/local_api` `#82`) / `0700` / `0600` atomic spool containment, HTTPS Supabase Auth + VietQR polling.
- **Estimated effort to port:** **3–6 engineer-months** with severe security regression risk if replaced by raw C image-decoder FFI.
- **Recommendation:** **KEEP IN `rustsale-engine` (Rust) — Permanent.**

### 4.2 Full 8-Module Decision Matrix (`rustsale-engine`, 59 Ops)

| Module | Ops | Decision | Rationale (80/20) | Re-evaluation Trigger |
| --- | ---: | --- | --- | --- |
| `whatsapp_ops` | 5 | **KEEP IN RUST** (Permanent) | Closed Signal/Noise/Protobuf protocol (`whatsapp-rust`) + persistent WS supervisor | None (protocol ecosystem lives in Rust) |
| `zalo_ops` | 11 | **KEEP IN RUST** (Permanent) | 24.4k LOC reverse-engineered Zalo Web protocol (`zca-rs`) + custom crypto + WS listener | None (protocol ecosystem lives in Rust) |
| `media_spool` (+ `#82` `local_api` `send_image`) | 5 | **KEEP IN RUST** (Permanent) | OS fd containment (`symlink_metadata` + `O_NOFOLLOW \| O_NONBLOCK` in `rustsale-engine`; `openat2` in `rustsale-core/local_api` `#82`; `0700`/`0600`), 24 MP/256 MiB safe image decode, QR PNG | None (security & memory-safety boundary) |
| `license` (+ `SecretStore`) | 10 | **KEEP IN RUST** (Permanent) | OS keyring (D-Bus/Keychain/DPAPI), hardware ID, Supabase HTTPS + background payment polling | Optional: pure offline JWT/tier checks only if ever needed in worker |
| `util_smtp_xlsx` | 6 | **KEEP IN RUST** (Long-Term) | `calamine` `.xlsx`/`.xls`/`.ods`, `zip` deflate, `lettre` SMTP TLS pool, `import-spool` PII containment, OS hardware ID | Upstream Rul stdlib ships streaming ZIP/DEFLATE + safe XLSX + SMTP TLS |
| `scraper_ops` (+ `cloak-runtime`) | 12 | **KEEP IN RUST** (Long-Term) | 14.3k LOC CDP WebSocket browser automation + HTML scraping + concurrent enrichment (`planGrid` 114 LOC alone is too small to split) | Only if CDP/browser automation is replaced by an external HTTP service |
| `outbox_ops` | 5 | **KEEP IN RUST** (Long-Term) | Thin 327 LOC bridge waking live in-process channel supervisors (`notify_outbox()`) and promoting staged spool files | Only if channel supervisors move behind an out-of-process queue/broker |
| `net1` (`facebook.*`, `catalog.loadCountry`) | 3 | **KEEP IN RUST NOW; CANDIDATE FOR RUL** | Smallest external-HTTP surface (1,019 prod LOC), currently on static `reqwest`/`rustls` HTTPS (unlike `lettre` SMTP's `native-tls`), but blocked today by 512 KiB `http_client.rls` body cap, missing streaming ZIP/DEFLATE, host OpenSSL 3 dependency in `tls.rls`, and `SecretStore` AES-GCM vaulting | Rul ships streaming HTTPS (>512 KiB) + bundled TLS/CA + streaming ZIP/DEFLATE + a `SecretStore` FFI/IPC bridge |
| `_transport_core` | 2 | **KEEP IN RUST** (Permanent) | Hosts the remaining 57 ops, `engine.lock`, single `CoreHost` runtime, multiplexed NDJSON framing | Retires only if 100% of engine ops leave Rust (not planned) |

---

## 5. Architectural Conclusion & Future Re-Evaluation Triggers

1. **The v4 two-process backend split is the right steady state.**
   - `rustsale-rul-worker` owns **100% of CRM/database/timeline/search/AI-rule compute** (pure Rul AOT, fast builds, zero Rust in the app build, sub-50 ms P99).
   - `rustsale-engine` owns **100% of OS/TLS/crypto/protocol/media/spreadsheet/keyring boundaries** (59 ops, `#![forbid(unsafe_code)]`, isolated process, built and cached independently of `app/`).
   - `app/` stays **0 lines of Rust** (`#190`), talking to both processes over the same transport-agnostic NDJSON protocol (`ARCHITECTURE.md` §3b), preserving desktop, web, server/container, and MCP readiness.
2. **Do not port sidecars to Rul merely for ideological purity.** Replacing memory-safe Rust crates (`image`, `calamine`, `lettre`, `whatsapp-rust`, `keyring`, `rustls`) with raw C FFI inside `.rls` would *increase* C memory-safety risk, external `.so`/`.dylib`/`.dll` packaging fragility, and maintenance cost without improving user latency or removing any app-job dependency.
3. **Concrete triggers to revisit `net1` (or `util_smtp_xlsx` CSV/HTTP slices) in Phase 3+:**
   - Upstream `rul-lang/rul` ships a portable, socket-integrated HTTPS client with streaming bodies (`> 512 KiB`), redirect/timeout support, and self-contained TLS (no host `libssl.so.3` drift).
   - Upstream `rul-lang/rul` ships bounded streaming `deflate`/ZIP decompression with zip-bomb limits.
   - A clean, audited `SecretStore` boundary exists so token vaulting never downgrades from OS keyring / `0600` file encryption.
4. **Follow-up issues:** None required now (`0` modules marked immediate `GO` under Rul v1.2.0 GA). This document closes `#251`.
