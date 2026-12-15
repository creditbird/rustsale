# RS-V4 #182 Slice B2: Zalo Engine Ops (`crates/rustsale-engine/src/zalo_ops/`)

## 1. Scope and Registration Contract

`crates/rustsale-engine/src/zalo_ops/` implements the 11 Zalo engine NDJSON ops listed in
`docs/v4/phase2-tsx-migration-plan.md` line 212 (`native/src/zalo.rs`, `native/src/conversation_network.rs`,
`native/src/campaigns.rs`).

To prevent Split-Brain `ConversationState` / `DbState` / `ZaloSessionSupervisor` instances across sibling
engine slices (`outbox_ops`, `whatsapp_ops`, `zalo_ops`), this module **never** creates its own
`rustsale_core::Core`, `ConversationState`, or `tokio::runtime::Runtime`. Instead it exports one type alias
and one registration entry point:

```rust
pub type CoreProvider = Arc<
    dyn Fn() -> Result<(rustsale_core::host::AppHandle, tokio::runtime::Handle), String>
        + Send
        + Sync,
>;

pub fn register(
    registry: &mut Registry,
    core: CoreProvider,
    data_dir: &Path,
) -> Result<(), RegisterError>
```

Every op resolves `DbState` and `ConversationState` from the single process-wide `AppHandle` owned by the
engine host (`main.rs`), executes async work on the shared `tokio::runtime::Handle`, and shares the single
SQLite WAL connection (`busy_timeout >= 5000ms`) and `ZaloSessionSupervisor`.

`register(...)` also creates `<data_dir>/qr-spool/` with owner-only permissions (`0700` on Unix) and sweeps
any stale `zalo-qr-*.png` files left over from a previous crash.

## 2. Registered NDJSON Ops (11)

All 11 ops run on `Lane::Slow` so network/Zalo I/O never blocks `ping` or `Lane::Fast` ops.
Argument objects accept canonical camelCase names (matching TSX / `native/`) and snake_case aliases.

| # | Op | Group | Lane | Args | Reply |
|---:|---|---|---|---|---|
| 1 | `campaigns.startZaloOutreach` | `Effect` | `Slow` | `{ imeis, templateId, leadIds, enableBurstLimit?, burstMaxMessages?, burstDelaySeconds?, interMessageDelaySeconds? }` | `{ queued, skipped, skipped_leads }` |
| 2 | `conversationNetwork.searchStickers` | `Read` | `Slow` | `{ conversationId, query, limit? }` (`limit` defaults to `20`, capped at `50`) | `ZaloStickerReference[]` |
| 3 | `conversationNetwork.stickerDetail` | `Read` | `Slow` | `{ conversationId, stickerId }` (`sticker` alias accepted) | `ZaloStickerReference \| null` |
| 4 | `conversationNetwork.recallMessage` | `Effect` | `Slow` | `{ messageId }` | `ConversationMessage` |
| 5 | `conversationNetwork.setReaction` | `Effect` | `Slow` | `{ messageId, reaction, active, count?, clientMutationId }` | `ConversationReactionMutationResult` |
| 6 | `conversationNetwork.deepScanGroupMembers` | `Effect` | `Slow` | `{ conversationId }` | `GroupMemberScanResult` |
| 7 | `conversationNetwork.syncZaloGroupHistory` | `Effect` | `Slow` | `{ conversationId }` | `number` (messages added) |
| 8 | `zalo.startQrLogin` | `Effect` | `Slow` | `{}` (single-flight; second concurrent call returns `-108` `ERR_BUSY`) | `null` |
| 9 | `zalo.deleteSession` | `Effect` | `Slow` | `{ imei }` (`accountKey` alias accepted) | `null` |
| 10 | `zalo.verifySession` | `Effect` | `Slow` | `{ imei }` (`accountKey` alias accepted) | `ZaloSessionStatus` |
| 11 | `zalo.reconnect` | `Effect` | `Slow` | `{ accountKey }` (`imei` alias accepted) | `null` |

### Error Handling

- Boundary validation failures (missing/invalid JSON, non-positive IDs, empty identifiers, control characters,
  unknown fields on `zalo.startQrLogin`, or `ConversationErrorCode::InvalidRequest`) return
  `{"err":{"code":-100,"message":"..."}}`.
- Concurrent `zalo.startQrLogin` returns `{"err":{"code":-108,"message":"..."}}`.
- Unavailable `CoreProvider`, missing managed state, or runtime shutdown returns
  `{"err":{"code":-109,"message":"..."}}`.
- Application / Zalo provider errors return `{"err":"..."}` (preserving snake_case `ConversationErrorCode`
  prefixes such as `account_disconnected: ...`, `provider_auth: ...`, `provider_failure: ...`).

## 3. Events, QR Spool (`ARCHITECTURE.md` §3b rule 4 & §3a rule 1), and Secret Hygiene

All events emitted by Zalo ops use kebab-case names over the engine `Outbox`:

- **QR login (`zalo.startQrLogin`):**
  - `zalo-qr-code`: `{ "qr_raw": "...", "qr_path": "<data_dir>/qr-spool/zalo-qr-....png", "code": "..." }`
    - `image_base64` is **never** emitted over NDJSON (§3a rule 1 & §3b rule 4).
    - When Zalo provides a PNG QR image, `zalo_ops` validates the 8-byte PNG signature and a 512 KiB decoded
      size cap, writes it atomically (`create_new`, `0600`) inside `<data_dir>/qr-spool/` (`0700`), and
      deletes it automatically when a newer QR arrives or when the login ends / cancels (`QrSpoolGuard`).
    - QR `token` and `GotLoginInfo` cookies/IMEI/user-agent never cross NDJSON.
  - `zalo-qr-scanned`: `{ "avatar": "...", "display_name": "..." }`
  - `zalo-qr-expired`: `null` (clears active spool file)
  - `zalo-qr-declined`: `null` (clears active spool file and cancels login)
  - `zalo-qr-success`: `{ "imei": "..." }` (after DB persistence, channel account reconciliation, and
    `ZaloSessionSupervisor::restart_account` succeed; full DB rollback on failure)
  - `zalo-qr-error`: `{ "message": "..." }` (redacted)
- **Outreach (`campaigns.startZaloOutreach`):**
  - `outreach-log`, `outreach-progress`, `outreach-complete` (emitted via shared `AppHandle` → engine `Outbox`).
- **Secret redaction (`redact.rs`):**
  - All error strings, `ZaloSessionStatus.error_message`, `zalo-qr-error` messages, and stderr diagnostics
    pass through `redact_secrets(...)`, scrubbing `zpw_sek`, `zpw_sekm`, `zpsid`, `zpsidv`, `cookies_json`,
    `Cookie`/`Set-Cookie`, `secret_key`/`session_key`, `Authorization`/`Bearer`, `image_base64`, and inline
    `data:image/...;base64,...` blobs.

## 4. Clean Shutdown on `stdin EOF`

- Every async op is spawned onto the shared `tokio::runtime::Handle` and awaited via a `tokio::sync::oneshot`
  channel (`run_on_core_runtime`).
- When `stdin` reaches EOF, `serve_with_on_start` closes the `Outbox` and returns immediately:
  - Any in-flight QR login callback observes `EventError::Closed` and returns `QRCallbackResult::Cancel`.
  - The host shutdown sequence stops `ZaloSessionSupervisor::stop_all().await` and shuts down the shared
    Tokio runtime (`shutdown_timeout`), aborting spawned Zalo tasks, unblocking any waiting `Slow` lane
    threads, and triggering `QrSpoolGuard::drop` + `ActiveLoginGuard::drop`.
