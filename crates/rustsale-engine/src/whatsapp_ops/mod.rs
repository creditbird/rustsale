//! WhatsApp engine ops for `rustsale-engine` (RS-V4 #182, slice B1).
//!
//! Exports a single registration entry point [`register`] that wires all 5 WhatsApp NDJSON
//! ops onto a [`Registry`] using the shared [`CoreProvider`] (zero private `ConversationState`
//! or Tokio runtime):
//! - `campaigns.startWhatsappCampaign` (`Group::Effect`, `Lane::Slow`)
//! - `conversationNetwork.startWhatsappQr` (`Group::Effect`, `Lane::Slow`)
//! - `conversationNetwork.cancelWhatsappQr` (`Group::Effect`, `Lane::Fast`)
//! - `conversationNetwork.whatsappQrImage` (`Group::Read`, `Lane::Fast`)
//! - `conversationNetwork.disconnectWhatsappAccount` (`Group::Effect`, `Lane::Slow`)

mod args;
mod runtime;
#[cfg(test)]
mod tests;

use crate::dispatch::{Group, Lane, Registry};
use runtime::WhatsappEngine;
use std::path::Path;
use std::sync::Arc;

pub use runtime::{CoreProvider, WhatsappEngineError};

/// Lifecycle guard returned by [`register`]. Calling [`Self::shutdown`] (or dropping the handle)
/// cancels active WhatsApp QR login attempts and signals the shared supervisor to stop
/// background workers cleanly on stdin EOF.
pub struct WhatsappHandle {
    engine: Arc<WhatsappEngine>,
}

impl WhatsappHandle {
    /// Cancels active WhatsApp QR login attempts and stops background workers cleanly.
    pub fn shutdown(&self) {
        self.engine.shutdown();
    }
}

impl Drop for WhatsappHandle {
    fn drop(&mut self) {
        self.engine.shutdown();
    }
}

/// Registers all 5 WhatsApp engine ops on `registry`, resolving the shared
/// `ConversationState` and Tokio runtime handle through `core`.
///
/// # Errors
/// Returns [`WhatsappEngineError`] if `data_dir` is empty or any op name is already taken.
pub fn register(
    registry: &mut Registry,
    core: CoreProvider,
    data_dir: &Path,
) -> Result<WhatsappHandle, WhatsappEngineError> {
    let engine = WhatsappEngine::new(core, data_dir)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "campaigns.startWhatsappCampaign",
            Group::Effect,
            Lane::Slow,
            move |ctx, args| e.op_start_whatsapp_campaign(ctx, args),
        )
        .map_err(WhatsappEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "conversationNetwork.startWhatsappQr",
            Group::Effect,
            Lane::Slow,
            move |ctx, args| e.op_start_whatsapp_qr(ctx, args),
        )
        .map_err(WhatsappEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "conversationNetwork.cancelWhatsappQr",
            Group::Effect,
            Lane::Fast,
            move |ctx, args| e.op_cancel_whatsapp_qr(ctx, args),
        )
        .map_err(WhatsappEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "conversationNetwork.whatsappQrImage",
            Group::Read,
            Lane::Fast,
            move |ctx, args| e.op_whatsapp_qr_image(ctx, args),
        )
        .map_err(WhatsappEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "conversationNetwork.disconnectWhatsappAccount",
            Group::Effect,
            Lane::Slow,
            move |ctx, args| e.op_disconnect_whatsapp_account(ctx, args),
        )
        .map_err(WhatsappEngineError::Register)?;

    Ok(WhatsappHandle { engine })
}
