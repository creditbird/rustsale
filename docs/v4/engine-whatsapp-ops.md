# RS-V4 #182 (Slice B1): WhatsApp Engine Ops

Module: `crates/rustsale-engine/src/whatsapp_ops/` (single public registration entry point `whatsapp_ops::register(&mut Registry, CoreProvider, &Path) -> Result<WhatsappHandle, WhatsappEngineError>`, wired with one line `pub mod whatsapp_ops;` in `crates/rustsale-engine/src/lib.rs`).

## Shared Core Architecture (Anti-Split-Brain)

`whatsapp_ops` never constructs a private `ConversationState` or private `tokio::runtime::Runtime`. Every stateful op resolves the process-wide `(rustsale_core::host::AppHandle, tokio::runtime::Handle)` through:

```rust
pub type CoreProvider = Arc<
    dyn Fn() -> Result<(rustsale_core::host::AppHandle, tokio::runtime::Handle), String>
        + Send
        + Sync,
>;
```

This keeps `whatsapp_ops`, `zalo_ops`, and `outbox_ops` on the exact same `Arc<ConversationState>` (and SQLite WAL connection pool with `busy_timeout = 5000 ms`), so accounts paired via WhatsApp QR are immediately visible to outbound message sending in `outbox_ops` with zero split-brain.

## 5 NDJSON Ops Contract

Matches `docs/v4/phase2-tsx-migration-plan.md` line 216 (`native/src/campaigns.rs`, `native/src/conversation_network.rs`, `native/src/qr.rs`). Malformed JSON, unknown fields, missing fields, path traversal, or out-of-range values fail at the protocol boundary with `-100` (`ERR_INVALID_REQUEST`). Domain errors return legacy v3 strings (`{"id":N,"err":"..."}`).

| # | Op | v3 Native Equivalent | Group | Lane | Args (JSON object) | Reply (`ok`) |
|---|---|---|---|---|---|---|
| 1 | `campaigns.startWhatsappCampaign` | `Campaigns.startWhatsappCampaign(campaignId)` | `Effect` | `Slow` | `{ campaign_id }` (alias `campaignId`, integer `> 0`) | `null` |
| 2 | `conversationNetwork.startWhatsappQr` | `ConversationNetwork.startWhatsappQr(attemptId)` | `Effect` | `Slow` | `{ attempt_id }` (alias `attemptId`, non-empty safe path component, `<= 128` bytes) | `null` |
| 3 | `conversationNetwork.cancelWhatsappQr` | `ConversationNetwork.cancelWhatsappQr(attemptId)` | `Effect` | `Fast` | `{ attempt_id }` (alias `attemptId`, non-empty safe path component, `<= 128` bytes) | `null` |
| 4 | `conversationNetwork.whatsappQrImage` | `ConversationNetwork.whatsappQrImage(qrRaw)` | `Read` | `Fast` | `{ qr_raw }` (aliases `qrRaw`, `qr_code`, `qrCode`; non-empty trimmed, `<= 2331` bytes) | `{"qr_code":"<raw>","format":"raw"}` |
| 5 | `conversationNetwork.disconnectWhatsappAccount` | `ConversationNetwork.disconnectWhatsappAccount(channelAccountId)` | `Effect` | `Slow` | `{ channel_account_id }` (alias `channelAccountId`, integer `> 0`) | `null` |

## QR Payload, Events & EOF Shutdown (`ARCHITECTURE.md` §3a rule 1 & §3b rule 4)

- **Raw QR data only (no base64 PNG):**
  - `WhatsAppLoginManager` emits kebab-case events through the shared `AppHandle` (`Ports.events` -> engine `Outbox`):
    - `{"event":"whatsapp-qr-code","data":{"attemptId":"...","qrRaw":"<raw>","expiresInSec":60,"sequence":1}}`
    - `{"event":"whatsapp-login-success","data":{"attemptId":"...","accountId":1,"accountKey":"wa_...","phoneNumber":"...","pushName":...,"lid":...,"avatarUrl":...}}`
    - `{"event":"whatsapp-login-error","data":{"attemptId":"...","error":"..."}}`
  - `conversationNetwork.whatsappQrImage` validates the QR string (non-empty trimmed, `<= 2331` bytes — version 40 EC level M cap) and returns `{"qr_code":"<raw>","format":"raw"}` so desktop, web, and headless/agent clients render the QR themselves without transferring base64 PNG data URLs over NDJSON and without writing session secrets to disk.
- **No duplicate event emission:** Because `Core` already binds `WhatsAppLoginManager` to the shared `AppHandle` whose `Ports.events` writes to `Outbox`, `whatsapp_ops` does not spawn a second event forwarder.
- **Clean stdin EOF shutdown:** When `stdin` closes, `WhatsappHandle::shutdown()` (also invoked on `Drop`) calls `whatsapp_login_manager.cancel_all()` (aborting active QR login tasks and removing `temp_<attempt_id>.db` files) and `whatsapp_supervisor.stop()` (cancelling background WhatsApp campaign workers), without shutting down the shared Tokio runtime owned by `main.rs` and without triggering lazy core startup if no WhatsApp op ran.
