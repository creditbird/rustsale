//! Runtime delegation and lifecycle management for the 5 WhatsApp engine ops.
//!
//! Never constructs a private `ConversationState` or private Tokio runtime; every stateful
//! op resolves the shared `(AppHandle, tokio::runtime::Handle)` from [`CoreProvider`] so
//! `whatsapp_ops`, `zalo_ops`, and `outbox_ops` share a single core state with zero
//! split-brain.

use super::args::{parse_attempt_id, parse_disconnect_account, parse_qr_raw, parse_start_campaign};
use crate::dispatch::{OpCtx, OpError, OpResult, RegisterError};
use crate::proto::ERR_INTERNAL;
use rustsale_core::conversation::commands::{self as conversation, ConversationState};
use rustsale_core::host::AppHandle;
use serde::Serialize;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use tokio::runtime::Handle;

/// Shared provider returning the process-wide `rustsale_core` [`AppHandle`] and
/// [`tokio::runtime::Handle`]. Shared across `whatsapp_ops`, `zalo_ops`, and `outbox_ops`.
pub type CoreProvider = Arc<dyn Fn() -> Result<(AppHandle, Handle), String> + Send + Sync>;

/// Why registering WhatsApp engine ops failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WhatsappEngineError {
    Register(RegisterError),
    InvalidDataDir,
}

impl std::fmt::Display for WhatsappEngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Register(err) => write!(f, "cannot register WhatsApp op: {err:?}"),
            Self::InvalidDataDir => f.write_str("WhatsApp engine data_dir must not be empty"),
        }
    }
}

impl std::error::Error for WhatsappEngineError {}

#[derive(Serialize)]
struct QrRawReply<'a> {
    qr_code: &'a str,
    format: &'static str,
}

pub(crate) struct WhatsappEngine {
    core: CoreProvider,
    cached_core: Mutex<Option<(AppHandle, Handle)>>,
    shutting_down: AtomicBool,
}

impl WhatsappEngine {
    pub(crate) fn new(
        core: CoreProvider,
        data_dir: &Path,
    ) -> Result<Arc<Self>, WhatsappEngineError> {
        if data_dir.as_os_str().is_empty() {
            return Err(WhatsappEngineError::InvalidDataDir);
        }
        Ok(Arc::new(Self {
            core,
            cached_core: Mutex::new(None),
            shutting_down: AtomicBool::new(false),
        }))
    }

    fn resolve_core(&self) -> Result<(AppHandle, Handle), OpError> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(OpError::Domain("engine is shutting down".to_string()));
        }
        let pair = (self.core)().map_err(|message| OpError::Coded {
            code: ERR_INTERNAL,
            message: format!("cannot access shared core handle: {message}"),
        })?;
        let mut slot = self
            .cached_core
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        *slot = Some(pair.clone());
        Ok(pair)
    }

    /// Stops active WhatsApp QR login attempts (deleting temporary session DB files) and
    /// signals the shared `WhatsAppSupervisor` cancellation token so background campaign
    /// workers stop cleanly on stdin EOF.
    ///
    /// Does not shut down the shared Tokio runtime (owned by `main.rs` / `core_host`) and
    /// never triggers lazy core initialization if no WhatsApp op touched the core.
    pub(crate) fn shutdown(&self) {
        if self.shutting_down.swap(true, Ordering::SeqCst) {
            return;
        }
        let cached = self
            .cached_core
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some((handle, _rt)) = cached {
            if let Some(state) = handle.try_state::<ConversationState>() {
                state.whatsapp_login_manager.cancel_all();
                state.whatsapp_supervisor.stop();
            }
        }
    }

    pub(crate) fn op_start_whatsapp_campaign(&self, _ctx: &OpCtx, args: &str) -> OpResult {
        let campaign_id = parse_start_campaign(args)?;
        let (handle, rt) = self.resolve_core()?;
        let state = handle
            .state::<ConversationState>()
            .map_err(|_| missing_conversation_state())?;
        rt.block_on(conversation::start_whatsapp_campaign(state, campaign_id))
            .map_err(OpError::Domain)?;
        Ok(String::from("null"))
    }

    pub(crate) fn op_start_whatsapp_qr(&self, _ctx: &OpCtx, args: &str) -> OpResult {
        let attempt_id = parse_attempt_id(args, "conversationNetwork.startWhatsappQr")?;
        let (handle, rt) = self.resolve_core()?;
        let state = handle
            .state::<ConversationState>()
            .map_err(|_| missing_conversation_state())?;
        let started = rt.block_on(conversation::start_whatsapp_qr_login(
            state.clone(),
            attempt_id.clone(),
        ));
        if self.shutting_down.load(Ordering::SeqCst) {
            let _ = state.whatsapp_login_manager.cancel_qr_login(&attempt_id);
            return Err(OpError::Domain("engine is shutting down".to_string()));
        }
        started.map_err(OpError::Domain)?;
        Ok(String::from("null"))
    }

    pub(crate) fn op_cancel_whatsapp_qr(&self, _ctx: &OpCtx, args: &str) -> OpResult {
        let attempt_id = parse_attempt_id(args, "conversationNetwork.cancelWhatsappQr")?;
        let (handle, _rt) = self.resolve_core()?;
        let state = handle
            .state::<ConversationState>()
            .map_err(|_| missing_conversation_state())?;
        conversation::cancel_whatsapp_qr_login(state, attempt_id).map_err(OpError::Domain)?;
        Ok(String::from("null"))
    }

    /// Validates the raw QR payload and returns it as structured raw QR data (`qr_code`,
    /// `format: "raw"`). Per `ARCHITECTURE.md` §3a rule 1 and §3b rule 4, no base64 PNG
    /// data URL is ever returned over NDJSON; clients render the raw QR string themselves.
    pub(crate) fn op_whatsapp_qr_image(&self, _ctx: &OpCtx, args: &str) -> OpResult {
        let qr_raw = parse_qr_raw(args)?;
        let reply = QrRawReply {
            qr_code: &qr_raw,
            format: "raw",
        };
        serde_json::to_string(&reply).map_err(|_| OpError::Coded {
            code: ERR_INTERNAL,
            message: "cannot encode WhatsApp QR reply".to_string(),
        })
    }

    pub(crate) fn op_disconnect_whatsapp_account(&self, _ctx: &OpCtx, args: &str) -> OpResult {
        let channel_account_id = parse_disconnect_account(args)?;
        let (handle, rt) = self.resolve_core()?;
        let state = handle
            .state::<ConversationState>()
            .map_err(|_| missing_conversation_state())?;
        rt.block_on(conversation::disconnect_whatsapp_account(
            state,
            channel_account_id,
        ))
        .map_err(OpError::Domain)?;
        Ok(String::from("null"))
    }
}

fn missing_conversation_state() -> OpError {
    OpError::Coded {
        code: ERR_INTERNAL,
        message: "conversation state is not registered on core handle".to_string(),
    }
}
