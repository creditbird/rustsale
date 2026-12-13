//! The outbox and group ops of W3 that stay in the engine (RS-V4 #174 slice 3, `docs/v4/engine-outbox-ops.md`).
//!
//! These five functions need a live [`ConversationState`]: `check_send_target` reads the connection status of the
//! channel account, the send paths claim staged attachments from the media spool, and every queued row wakes the
//! channel supervisors (`notify_outbox`). `docs/v4/phase2-tsx-migration-plan.md` keeps such operations in the
//! engine sidecar; the queue rows themselves are read by the Rul worker.
//!
//! | Op | Group | Lane | Core call |
//! |---|---|---|---|
//! | `conversationActions.sendMessage` | `Effect` | `Fast` | `check_send_target` then `send_conversation_message` |
//! | `conversationActions.sendBatch` | `Effect` | `Slow` | `send_conversation_batch` (promotes staged files) |
//! | `conversationNetwork.startDirect` | `Effect` | `Slow` | `start_direct_conversation` |
//! | `conversationNetwork.forwardMessage` | `Effect` | `Slow` | `forward_conversation_message` |
//! | `conversationNetwork.importGroupMembers` | `Effect` | `Slow` | `batch_import_group_members_to_leads` |
//!
//! Arguments and replies have the shape of the native module they replace: `camelCase` for the four conversation
//! requests, `snake_case` for `importGroupMembers` (the core struct has no rename, and the app sends it that way).
//! Failures are `{"code":N,"message":"..."}` ([`errors`]).
//!
//! This module never builds a core. [`register`] takes the [`CoreProvider`] of `core_host`, the same one the Zalo and
//! WhatsApp ops get, so there is one [`ConversationState`] per process and the supervisors that deliver the queued
//! rows are the ones `notify_outbox` wakes. The core starts on the first call of an op.

pub mod errors;
#[cfg(test)]
mod tests;

use crate::core_host::CoreProvider;
use crate::dispatch::{Group, Lane, OpError, OpResult, RegisterError, Registry};
use errors::{
    cannot_encode, core_unavailable, from_command_error, from_core_text, from_send_target,
    id_out_of_range, invalid_args,
};
use rustsale_core::commands::{self as core_commands, BatchImportGroupMembersRequest};
use rustsale_core::conversation::commands::{self, ConversationState};
use rustsale_core::conversation::types::{
    ConversationSendPartContent, ForwardConversationMessageRequest, SendConversationBatchRequest,
    SendConversationMessageRequest, StartDirectConversationRequest,
};
use rustsale_core::host::{AppHandle, State};
use serde::{de::DeserializeOwned, Serialize};

/// The largest row id JS holds exactly (the native `id64` bound).
const MAX_SAFE_ID: i64 = 9_007_199_254_740_992;

pub const OP_SEND_MESSAGE: &str = "conversationActions.sendMessage";
pub const OP_SEND_BATCH: &str = "conversationActions.sendBatch";
pub const OP_START_DIRECT: &str = "conversationNetwork.startDirect";
pub const OP_FORWARD_MESSAGE: &str = "conversationNetwork.forwardMessage";
pub const OP_IMPORT_GROUP_MEMBERS: &str = "conversationNetwork.importGroupMembers";
/// Read op: reaction groups of a page of messages (the worker timeline ops do not project them).
pub const OP_MESSAGE_REACTIONS: &str = "conversationActions.messageReactions";
/// The most message ids one `messageReactions` call accepts (a timeline page is far smaller).
const MAX_REACTION_IDS: usize = 500;

type Handler = fn(&AppHandle, &str) -> OpResult;

/// Registers the five ops on `registry`. Nothing is registered when any of the names is taken.
///
/// # Errors
/// [`RegisterError::Duplicate`] when an op name already exists.
pub fn register(registry: &mut Registry, provider: CoreProvider) -> Result<(), RegisterError> {
    let table: [(&str, Lane, Handler); 5] = [
        (OP_SEND_MESSAGE, Lane::Fast, send_message),
        (OP_SEND_BATCH, Lane::Slow, send_batch),
        (OP_START_DIRECT, Lane::Slow, start_direct),
        (OP_FORWARD_MESSAGE, Lane::Slow, forward_message),
        (OP_IMPORT_GROUP_MEMBERS, Lane::Slow, import_group_members),
    ];
    if table
        .iter()
        .any(|(name, _, _)| registry.group_of(name).is_some())
        || registry.group_of(OP_MESSAGE_REACTIONS).is_some()
    {
        return Err(RegisterError::Duplicate);
    }
    for (name, lane, handler) in table {
        let provider = CoreProvider::clone(&provider);
        registry.register(name, Group::Effect, lane, move |_ctx, args| {
            // The first call starts the shared core; later calls get the same handles.
            let (app, runtime) = provider().map_err(|detail| core_unavailable(&detail))?;
            // Core code may spawn tasks (`notify_outbox`): they need the runtime of the core.
            let _entered = runtime.enter();
            handler(&app, args)
        })?;
    }
    let reactions_provider = CoreProvider::clone(&provider);
    registry.register(
        OP_MESSAGE_REACTIONS,
        Group::Read,
        Lane::Fast,
        move |_ctx, args| {
            let (app, runtime) =
                reactions_provider().map_err(|detail| core_unavailable(&detail))?;
            let _entered = runtime.enter();
            message_reactions(&app, args)
        },
    )?;
    Ok(())
}

fn conversation_state(app: &AppHandle) -> Result<State<'_, ConversationState>, OpError> {
    app.state::<ConversationState>()
        .map_err(|e| core_unavailable(&e.to_string()))
}

fn parse<T: DeserializeOwned>(args: &str, op: &str) -> Result<T, OpError> {
    serde_json::from_str(args).map_err(|_| invalid_args(op))
}

fn to_json<T: Serialize>(value: &T) -> OpResult {
    serde_json::to_string(value).map_err(|_| cannot_encode())
}

fn check_id(id: i64) -> Result<i64, OpError> {
    if (0..=MAX_SAFE_ID).contains(&id) {
        Ok(id)
    } else {
        Err(id_out_of_range())
    }
}

fn check_opt_id(id: Option<i64>) -> Result<Option<i64>, OpError> {
    id.map(check_id).transpose()
}

/// Queues one text message. A missing conversation or account is not found, an account of another conversation
/// is invalid and an account that is not connected is `account_disconnected`; nothing is queued then.
fn send_message(app: &AppHandle, args: &str) -> OpResult {
    let request: SendConversationMessageRequest = parse(args, OP_SEND_MESSAGE)?;
    check_id(request.conversation_id)?;
    check_id(request.channel_account_id)?;
    check_opt_id(request.reply_to_message_id)?;
    let state = conversation_state(app)?;
    commands::check_send_target(&state, &request).map_err(|e| from_send_target(&e))?;
    let message = commands::send_conversation_message(state, request).map_err(from_core_text)?;
    to_json(&message)
}

/// Queues a message of several parts. Only the `HUMAN_AGENT` tag is accepted.
fn send_batch(app: &AppHandle, args: &str) -> OpResult {
    let request: SendConversationBatchRequest = parse(args, OP_SEND_BATCH)?;
    check_id(request.conversation_id)?;
    check_opt_id(request.reply_to_message_id)?;
    for part in &request.parts {
        match &part.content {
            ConversationSendPartContent::Text { mentions, .. } => {
                for mention in mentions {
                    check_opt_id(mention.target_identity_id)?;
                }
            }
            ConversationSendPartContent::Forward { source_message_id } => {
                check_id(*source_message_id)?;
            }
            ConversationSendPartContent::Sticker { .. }
            | ConversationSendPartContent::Attachment { .. } => {}
        }
    }
    let state = conversation_state(app)?;
    let result =
        commands::send_conversation_batch(state, request).map_err(|e| from_command_error(&e))?;
    to_json(&result)
}

/// Opens a direct conversation and queues its first message.
fn start_direct(app: &AppHandle, args: &str) -> OpResult {
    let request: StartDirectConversationRequest = parse(args, OP_START_DIRECT)?;
    check_id(request.channel_account_id)?;
    let state = conversation_state(app)?;
    let message = commands::start_direct_conversation(state, request).map_err(from_core_text)?;
    to_json(&message)
}

/// Forwards one message to several conversations; the reply is the operation with per-target results.
fn forward_message(app: &AppHandle, args: &str) -> OpResult {
    let request: ForwardConversationMessageRequest = parse(args, OP_FORWARD_MESSAGE)?;
    check_id(request.source_message_id)?;
    for id in &request.target_conversation_ids {
        check_id(*id)?;
    }
    let state = conversation_state(app)?;
    let result = commands::forward_conversation_message(state, request)
        .map_err(|e| from_command_error(&e))?;
    to_json(&result)
}

/// Imports the members of a group conversation as leads. The request is `snake_case` (the core struct).
fn import_group_members(app: &AppHandle, args: &str) -> OpResult {
    let request: BatchImportGroupMembersRequest = parse(args, OP_IMPORT_GROUP_MEMBERS)?;
    check_id(request.conversation_id)?;
    for category in &request.category_ids {
        if !(0..=i32::MAX).contains(category) {
            return Err(id_out_of_range());
        }
    }
    for member in &request.members {
        check_opt_id(member.identity_id)?;
    }
    let state = conversation_state(app)?;
    let result = core_commands::batch_import_group_members_to_leads(state, request)
        .map_err(from_core_text)?;
    to_json(&result)
}

/// Arguments of `conversationActions.messageReactions`.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct MessageReactionsArgs {
    #[serde(alias = "messageIds")]
    message_ids: Vec<i64>,
}

/// Reaction groups per message id: `{ "<message_id>": [group, ...] }`. Messages with no live reaction are left out.
fn message_reactions(app: &AppHandle, args: &str) -> OpResult {
    let request: MessageReactionsArgs = parse(args, OP_MESSAGE_REACTIONS)?;
    if request.message_ids.len() > MAX_REACTION_IDS {
        return Err(invalid_args(OP_MESSAGE_REACTIONS));
    }
    for id in &request.message_ids {
        check_id(*id)?;
    }
    let state = conversation_state(app)?;
    let groups = state
        .service
        .message_reaction_groups(&request.message_ids)
        .map_err(|e| from_core_text(e.to_string()))?;
    to_json(&groups)
}
