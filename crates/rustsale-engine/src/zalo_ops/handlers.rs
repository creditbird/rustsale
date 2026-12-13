//! NDJSON op handlers for the 11 `#182` Slice B2 Zalo engine ops.
//!
//! Every handler obtains the shared `(AppHandle, tokio::runtime::Handle)` from [`CoreProvider`]
//! (owned at the engine host level — never creating a second `ConversationState` or Tokio runtime),
//! spawns its async future onto that shared runtime, and redacts any secret material before
//! returning replies or errors.

use crate::dispatch::{Group, Lane, OpCtx, OpError, OpResult, RegisterError, Registry};
use crate::proto::{ERR_BUSY, ERR_INTERNAL, ERR_INVALID_REQUEST};
use crate::zalo_ops::args::{
    ConversationIdArgs, RecallMessageArgs, ReconnectArgs, SearchStickersArgs, SessionKeyArgs,
    SetReactionArgs, StartQrLoginArgs, StartZaloOutreachArgs, StickerDetailArgs,
};
use crate::zalo_ops::qr;
use crate::zalo_ops::redact::redact_secrets;
use crate::zalo_ops::CoreProvider;
use rustsale_core::commands::{self as core_commands, DbState};
use rustsale_core::conversation::commands::{self as conv_commands, ConversationState};
use rustsale_core::conversation::error::{ConversationCommandError, ConversationErrorCode};
use rustsale_core::host::{AppHandle, HostError};
use serde::Serialize;
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub(crate) const OP_START_ZALO_OUTREACH: &str = "campaigns.startZaloOutreach";
pub(crate) const OP_SEARCH_STICKERS: &str = "conversationNetwork.searchStickers";
pub(crate) const OP_STICKER_DETAIL: &str = "conversationNetwork.stickerDetail";
pub(crate) const OP_RECALL_MESSAGE: &str = "conversationNetwork.recallMessage";
pub(crate) const OP_SET_REACTION: &str = "conversationNetwork.setReaction";
pub(crate) const OP_DEEP_SCAN_GROUP_MEMBERS: &str = "conversationNetwork.deepScanGroupMembers";
pub(crate) const OP_SYNC_ZALO_GROUP_HISTORY: &str = "conversationNetwork.syncZaloGroupHistory";
pub(crate) const OP_ZALO_START_QR_LOGIN: &str = "zalo.startQrLogin";
pub(crate) const OP_ZALO_DELETE_SESSION: &str = "zalo.deleteSession";
pub(crate) const OP_ZALO_VERIFY_SESSION: &str = "zalo.verifySession";
pub(crate) const OP_ZALO_RECONNECT: &str = "zalo.reconnect";

/// Shared state across all 11 Zalo op closures.
///
/// Holds only the `CoreProvider` handle, fallback `data_dir`, and single-flight QR login lock —
/// never owns a separate `ConversationState`, `DbState`, or Tokio `Runtime`.
pub(crate) struct ZaloOpsContext {
    pub(crate) core: CoreProvider,
    pub(crate) data_dir: PathBuf,
    pub(crate) qr_login_active: Arc<AtomicBool>,
}

struct ActiveLoginGuard(Arc<AtomicBool>);

impl Drop for ActiveLoginGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Registers all 11 Zalo engine ops on `registry`.
pub(crate) fn register_all(
    registry: &mut Registry,
    state: Arc<ZaloOpsContext>,
) -> Result<(), RegisterError> {
    register_start_zalo_outreach(registry, Arc::clone(&state))?;
    register_search_stickers(registry, Arc::clone(&state))?;
    register_sticker_detail(registry, Arc::clone(&state))?;
    register_recall_message(registry, Arc::clone(&state))?;
    register_set_reaction(registry, Arc::clone(&state))?;
    register_deep_scan_group_members(registry, Arc::clone(&state))?;
    register_sync_zalo_group_history(registry, Arc::clone(&state))?;
    register_start_qr_login(registry, Arc::clone(&state))?;
    register_delete_session(registry, Arc::clone(&state))?;
    register_verify_session(registry, Arc::clone(&state))?;
    register_reconnect(registry, state)?;
    Ok(())
}

fn acquire_core(state: &ZaloOpsContext) -> Result<(AppHandle, tokio::runtime::Handle), OpError> {
    (state.core)().map_err(|err| OpError::Coded {
        code: ERR_INTERNAL,
        message: format!("core runtime unavailable: {}", redact_secrets(&err)),
    })
}

/// Spawns `fut` on the shared core Tokio runtime and waits on a oneshot channel.
///
/// Running the future as a spawned task (rather than `Handle::block_on`) ensures that shutting
/// down the shared Tokio runtime on `stdin EOF` cancels in-flight Zalo tasks immediately and
/// unblocks the engine worker thread cleanly.
pub(crate) fn run_on_core_runtime<F, T>(rt: &tokio::runtime::Handle, fut: F) -> Result<T, OpError>
where
    F: Future<Output = Result<T, OpError>> + Send + 'static,
    T: Send + 'static,
{
    let (tx, rx) = tokio::sync::oneshot::channel();
    rt.spawn(async move {
        let outcome = fut.await;
        let _ = tx.send(outcome);
    });
    match rx.blocking_recv() {
        Ok(outcome) => outcome,
        Err(_) => Err(OpError::Coded {
            code: ERR_INTERNAL,
            message: String::from("engine runtime shut down while operation was running"),
        }),
    }
}

fn map_host_error(err: HostError) -> OpError {
    OpError::Coded {
        code: ERR_INTERNAL,
        message: redact_secrets(&err.to_string()),
    }
}

fn map_domain_error(err: String) -> OpError {
    OpError::Domain(redact_secrets(&err))
}

fn map_conv_error(err: ConversationCommandError) -> OpError {
    let safe_msg = redact_secrets(&err.message);
    if err.code == ConversationErrorCode::InvalidRequest {
        OpError::Coded {
            code: ERR_INVALID_REQUEST,
            message: safe_msg,
        }
    } else {
        OpError::Domain(format!("{}: {safe_msg}", err.code.as_str()))
    }
}

fn serialize_ok<T: Serialize>(value: &T) -> OpResult {
    serde_json::to_string(value).map_err(|e| OpError::Coded {
        code: ERR_INTERNAL,
        message: format!("failed to serialize reply: {e}"),
    })
}

fn effective_data_dir(ctx: &OpCtx, state: &ZaloOpsContext) -> PathBuf {
    if ctx.data_dir.as_os_str().is_empty() {
        state.data_dir.clone()
    } else {
        ctx.data_dir.clone()
    }
}

fn register_start_zalo_outreach(
    registry: &mut Registry,
    state: Arc<ZaloOpsContext>,
) -> Result<(), RegisterError> {
    registry.register(
        OP_START_ZALO_OUTREACH,
        Group::Effect,
        Lane::Slow,
        move |_ctx, raw| {
            let args = StartZaloOutreachArgs::parse(raw)?;
            let (app_handle, rt) = acquire_core(&state)?;
            let result = run_on_core_runtime(&rt, async move {
                core_commands::start_zalo_outreach(
                    app_handle,
                    args.imeis,
                    args.template_id,
                    args.lead_ids,
                    args.enable_burst_limit,
                    args.burst_max_messages,
                    args.burst_delay_seconds,
                    args.inter_message_delay_seconds,
                )
                .await
                .map_err(map_domain_error)
            })?;
            serialize_ok(&result)
        },
    )
}

fn register_search_stickers(
    registry: &mut Registry,
    state: Arc<ZaloOpsContext>,
) -> Result<(), RegisterError> {
    registry.register(
        OP_SEARCH_STICKERS,
        Group::Read,
        Lane::Slow,
        move |_ctx, raw| {
            let (conversation_id, query, limit) = SearchStickersArgs::parse(raw)?;
            let (app_handle, rt) = acquire_core(&state)?;
            let result = run_on_core_runtime(&rt, async move {
                let conv_state = app_handle
                    .state::<ConversationState>()
                    .map_err(map_host_error)?;
                conv_commands::search_zalo_stickers(conv_state, conversation_id, query, limit)
                    .await
                    .map_err(map_conv_error)
            })?;
            serialize_ok(&result)
        },
    )
}

fn register_sticker_detail(
    registry: &mut Registry,
    state: Arc<ZaloOpsContext>,
) -> Result<(), RegisterError> {
    registry.register(
        OP_STICKER_DETAIL,
        Group::Read,
        Lane::Slow,
        move |_ctx, raw| {
            let (conversation_id, sticker_id) = StickerDetailArgs::parse(raw)?;
            let (app_handle, rt) = acquire_core(&state)?;
            let result = run_on_core_runtime(&rt, async move {
                let conv_state = app_handle
                    .state::<ConversationState>()
                    .map_err(map_host_error)?;
                conv_commands::get_zalo_sticker_detail(conv_state, conversation_id, sticker_id)
                    .await
                    .map_err(map_conv_error)
            })?;
            serialize_ok(&result)
        },
    )
}

fn register_recall_message(
    registry: &mut Registry,
    state: Arc<ZaloOpsContext>,
) -> Result<(), RegisterError> {
    registry.register(
        OP_RECALL_MESSAGE,
        Group::Effect,
        Lane::Slow,
        move |_ctx, raw| {
            let request = RecallMessageArgs::parse(raw)?;
            let (app_handle, rt) = acquire_core(&state)?;
            let result = run_on_core_runtime(&rt, async move {
                let conv_state = app_handle
                    .state::<ConversationState>()
                    .map_err(map_host_error)?;
                conv_commands::recall_conversation_message(conv_state, request)
                    .await
                    .map_err(map_conv_error)
            })?;
            serialize_ok(&result)
        },
    )
}

fn register_set_reaction(
    registry: &mut Registry,
    state: Arc<ZaloOpsContext>,
) -> Result<(), RegisterError> {
    registry.register(
        OP_SET_REACTION,
        Group::Effect,
        Lane::Slow,
        move |_ctx, raw| {
            let request = SetReactionArgs::parse(raw)?;
            let (app_handle, rt) = acquire_core(&state)?;
            let result = run_on_core_runtime(&rt, async move {
                let conv_state = app_handle
                    .state::<ConversationState>()
                    .map_err(map_host_error)?;
                conv_commands::set_conversation_reaction(conv_state, request)
                    .await
                    .map_err(map_conv_error)
            })?;
            serialize_ok(&result)
        },
    )
}

fn register_deep_scan_group_members(
    registry: &mut Registry,
    state: Arc<ZaloOpsContext>,
) -> Result<(), RegisterError> {
    registry.register(
        OP_DEEP_SCAN_GROUP_MEMBERS,
        Group::Effect,
        Lane::Slow,
        move |_ctx, raw| {
            let conversation_id = ConversationIdArgs::parse(raw)?;
            let (app_handle, rt) = acquire_core(&state)?;
            let result = run_on_core_runtime(&rt, async move {
                let db_state = app_handle.state::<DbState>().map_err(map_host_error)?;
                let conv_state = app_handle
                    .state::<ConversationState>()
                    .map_err(map_host_error)?;
                core_commands::sync_and_deep_scan_group_members(
                    db_state,
                    conv_state,
                    conversation_id,
                )
                .await
                .map_err(map_domain_error)
            })?;
            serialize_ok(&result)
        },
    )
}

fn register_sync_zalo_group_history(
    registry: &mut Registry,
    state: Arc<ZaloOpsContext>,
) -> Result<(), RegisterError> {
    registry.register(
        OP_SYNC_ZALO_GROUP_HISTORY,
        Group::Effect,
        Lane::Slow,
        move |_ctx, raw| {
            let conversation_id = ConversationIdArgs::parse(raw)?;
            let (app_handle, rt) = acquire_core(&state)?;
            let result = run_on_core_runtime(&rt, async move {
                let conv_state = app_handle
                    .state::<ConversationState>()
                    .map_err(map_host_error)?;
                conv_commands::sync_zalo_group_chat_history(conv_state, conversation_id)
                    .await
                    .map_err(map_domain_error)
            })?;
            serialize_ok(&result)
        },
    )
}

fn register_start_qr_login(
    registry: &mut Registry,
    state: Arc<ZaloOpsContext>,
) -> Result<(), RegisterError> {
    registry.register(
        OP_ZALO_START_QR_LOGIN,
        Group::Effect,
        Lane::Slow,
        move |ctx, raw| {
            let _ = StartQrLoginArgs::parse(raw)?;
            let (app_handle, rt) = acquire_core(&state)?;
            if state
                .qr_login_active
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
            {
                return Err(OpError::Coded {
                    code: ERR_BUSY,
                    message: String::from("a Zalo QR login is already in progress"),
                });
            }
            let active_guard = ActiveLoginGuard(Arc::clone(&state.qr_login_active));
            let events = ctx.events.clone();
            let data_dir = effective_data_dir(ctx, &state);
            run_on_core_runtime(&rt, async move {
                let _guard = active_guard;
                qr::run_zalo_qr_login(app_handle, events, data_dir)
                    .await
                    .map_err(map_domain_error)
            })?;
            serialize_ok(&())
        },
    )
}

fn register_delete_session(
    registry: &mut Registry,
    state: Arc<ZaloOpsContext>,
) -> Result<(), RegisterError> {
    registry.register(
        OP_ZALO_DELETE_SESSION,
        Group::Effect,
        Lane::Slow,
        move |_ctx, raw| {
            let imei = SessionKeyArgs::parse(raw)?;
            let (app_handle, rt) = acquire_core(&state)?;
            run_on_core_runtime(&rt, async move {
                let app_for_call = app_handle.clone();
                let db_state = app_handle.state::<DbState>().map_err(map_host_error)?;
                core_commands::delete_zalo_session(app_for_call, imei, db_state)
                    .await
                    .map_err(map_domain_error)
            })?;
            serialize_ok(&())
        },
    )
}

fn register_verify_session(
    registry: &mut Registry,
    state: Arc<ZaloOpsContext>,
) -> Result<(), RegisterError> {
    registry.register(
        OP_ZALO_VERIFY_SESSION,
        Group::Effect,
        Lane::Slow,
        move |_ctx, raw| {
            let imei = SessionKeyArgs::parse(raw)?;
            let (app_handle, rt) = acquire_core(&state)?;
            let mut status = run_on_core_runtime(&rt, async move {
                let db_state = app_handle.state::<DbState>().map_err(map_host_error)?;
                core_commands::verify_zalo_session(imei, db_state)
                    .await
                    .map_err(map_domain_error)
            })?;
            if let Some(msg) = status.error_message.take() {
                status.error_message = Some(redact_secrets(&msg));
            }
            serialize_ok(&status)
        },
    )
}

fn register_reconnect(
    registry: &mut Registry,
    state: Arc<ZaloOpsContext>,
) -> Result<(), RegisterError> {
    registry.register(
        OP_ZALO_RECONNECT,
        Group::Effect,
        Lane::Slow,
        move |_ctx, raw| {
            let account_key = ReconnectArgs::parse(raw)?;
            let (app_handle, rt) = acquire_core(&state)?;
            run_on_core_runtime(&rt, async move {
                let conv_state = app_handle
                    .state::<ConversationState>()
                    .map_err(map_host_error)?;
                conv_commands::restart_conversation_account(conv_state, account_key)
                    .await
                    .map_err(map_domain_error)
            })?;
            serialize_ok(&())
        },
    )
}
