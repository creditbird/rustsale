//! RS-V4 #182 Slice B2: the 11 Zalo engine NDJSON ops (`docs/v4/phase2-tsx-migration-plan.md` line 212).
//!
//! Exports a single entry point [`register`] and the shared [`CoreProvider`] type alias so sibling
//! `#182` slices (`outbox_ops`, `whatsapp_ops`, `zalo_ops`) share one `rustsale_core::Core`
//! (`AppHandle` → one `Arc<ConversationState>`, one `DbState`) and one `tokio::runtime::Handle`
//! with zero Split-Brain state and zero cross-branch merge conflicts.

mod args;
mod handlers;
mod qr;
mod redact;

#[cfg(test)]
mod tests;

use crate::dispatch::{RegisterError, Registry};
use handlers::ZaloOpsContext;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

/// Provider returning the shared process-wide `(AppHandle, tokio::runtime::Handle)` owned by the
/// engine host (`main.rs`).
///
/// Shared across `outbox_ops`, `whatsapp_ops`, and `zalo_ops` so all conversation ops observe the
/// exact same `ConversationState`, `DbState`, SQLite WAL connection, and `ZaloSessionSupervisor`.
pub type CoreProvider = Arc<
    dyn Fn() -> Result<(rustsale_core::host::AppHandle, tokio::runtime::Handle), String>
        + Send
        + Sync,
>;

/// Registers all 11 `#182` Slice B2 Zalo ops on `registry` and sweeps stale QR PNGs from
/// `<data_dir>/qr-spool` (ensuring directory mode `0700` on Unix).
///
/// # Errors
/// Returns [`RegisterError`] if any op name is already registered.
pub fn register(
    registry: &mut Registry,
    core: CoreProvider,
    data_dir: &Path,
) -> Result<(), RegisterError> {
    qr::prepare_and_sweep_spool(data_dir);
    let state = Arc::new(ZaloOpsContext {
        core,
        data_dir: data_dir.to_path_buf(),
        qr_login_active: Arc::new(AtomicBool::new(false)),
    });
    handlers::register_all(registry, state)
}
