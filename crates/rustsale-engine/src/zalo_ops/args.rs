//! Strict NDJSON argument schemas and boundary validators for the 11 `#182` Slice B2 Zalo ops.
//!
//! Every op accepts canonical camelCase field names (matching TSX / `native/src/*`) as well as
//! snake_case aliases so callers from both TSX and CLI/agent harnesses interoperate cleanly.

use crate::dispatch::OpError;
use crate::proto::ERR_INVALID_REQUEST;
use rustsale_core::conversation::types::{
    ConversationReactionCode, RecallMessageRequest, SetConversationReactionRequest,
};
use serde::de::DeserializeOwned;
use serde::Deserialize;

/// Default sticker search page size (matches `native/src/conversation_network.rs`).
pub(crate) const DEFAULT_STICKER_LIMIT: u32 = 20;

/// Upper bound on sticker search limit to protect upstream API and reply size.
pub(crate) const MAX_STICKER_LIMIT: u32 = 50;

/// Maximum length of an IMEI / provider account key string.
pub(crate) const MAX_ACCOUNT_KEY_BYTES: usize = 256;

/// Maximum length of a sticker search query string.
pub(crate) const MAX_STICKER_QUERY_BYTES: usize = 256;

/// Maximum length of a reaction `clientMutationId`.
pub(crate) const MAX_CLIENT_MUTATION_ID_BYTES: usize = 128;

/// Largest integer JS `number` represents exactly (`2^53`).
const MAX_SAFE_JS_INT: i64 = 9_007_199_254_740_992;

pub(crate) fn parse_json<T: DeserializeOwned>(raw: &str) -> Result<T, OpError> {
    serde_json::from_str::<T>(raw).map_err(|e| invalid_request(format!("invalid arguments: {e}")))
}

pub(crate) fn invalid_request(message: impl Into<String>) -> OpError {
    OpError::Coded {
        code: ERR_INVALID_REQUEST,
        message: message.into(),
    }
}

fn validate_positive_i64(field: &str, value: i64) -> Result<i64, OpError> {
    if value <= 0 || value > MAX_SAFE_JS_INT {
        return Err(invalid_request(format!(
            "{field} must be a positive integer within safe range"
        )));
    }
    Ok(value)
}

fn validate_positive_i32(field: &str, value: i32) -> Result<i32, OpError> {
    if value <= 0 {
        return Err(invalid_request(format!(
            "{field} must be a positive integer"
        )));
    }
    Ok(value)
}

fn validate_non_empty_identifier(
    field: &str,
    value: &str,
    max_bytes: usize,
) -> Result<String, OpError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(invalid_request(format!("{field} must not be empty")));
    }
    if trimmed.len() > max_bytes {
        return Err(invalid_request(format!(
            "{field} exceeds maximum length of {max_bytes} bytes"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(invalid_request(format!(
            "{field} must not contain control characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Args for `campaigns.startZaloOutreach`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartZaloOutreachArgs {
    #[serde(default)]
    pub imeis: Vec<String>,
    #[serde(alias = "template_id")]
    pub template_id: i32,
    #[serde(alias = "lead_ids")]
    pub lead_ids: Vec<i32>,
    #[serde(default, alias = "enable_burst_limit")]
    pub enable_burst_limit: Option<bool>,
    #[serde(default, alias = "burst_max_messages")]
    pub burst_max_messages: Option<u32>,
    #[serde(default, alias = "burst_delay_seconds")]
    pub burst_delay_seconds: Option<u64>,
    #[serde(default, alias = "inter_message_delay_seconds")]
    pub inter_message_delay_seconds: Option<u64>,
}

impl StartZaloOutreachArgs {
    pub(crate) fn parse(raw: &str) -> Result<Self, OpError> {
        let mut args: Self = parse_json(raw)?;
        args.template_id = validate_positive_i32("templateId", args.template_id)?;
        for &lead_id in &args.lead_ids {
            let _ = validate_positive_i32("leadIds[]", lead_id)?;
        }
        let mut cleaned_imeis = Vec::with_capacity(args.imeis.len());
        for imei in &args.imeis {
            cleaned_imeis.push(validate_non_empty_identifier(
                "imeis[]",
                imei,
                MAX_ACCOUNT_KEY_BYTES,
            )?);
        }
        args.imeis = cleaned_imeis;
        Ok(args)
    }
}

/// Args for `conversationNetwork.searchStickers`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SearchStickersArgs {
    #[serde(alias = "conversation_id")]
    pub conversation_id: i64,
    pub query: String,
    #[serde(default)]
    pub limit: Option<u32>,
}

impl SearchStickersArgs {
    pub(crate) fn parse(raw: &str) -> Result<(i64, String, u32), OpError> {
        let args: Self = parse_json(raw)?;
        let conversation_id = validate_positive_i64("conversationId", args.conversation_id)?;
        if args.query.len() > MAX_STICKER_QUERY_BYTES {
            return Err(invalid_request(format!(
                "query exceeds maximum length of {MAX_STICKER_QUERY_BYTES} bytes"
            )));
        }
        if args.query.chars().any(char::is_control) {
            return Err(invalid_request("query must not contain control characters"));
        }
        let effective_limit = match args.limit {
            None | Some(0) => DEFAULT_STICKER_LIMIT,
            Some(n) => n.min(MAX_STICKER_LIMIT),
        };
        Ok((conversation_id, args.query, effective_limit))
    }
}

/// Args for `conversationNetwork.stickerDetail`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StickerDetailArgs {
    #[serde(alias = "conversation_id")]
    pub conversation_id: i64,
    #[serde(alias = "sticker_id", alias = "sticker")]
    pub sticker_id: u32,
}

impl StickerDetailArgs {
    pub(crate) fn parse(raw: &str) -> Result<(i64, u32), OpError> {
        let args: Self = parse_json(raw)?;
        let conversation_id = validate_positive_i64("conversationId", args.conversation_id)?;
        Ok((conversation_id, args.sticker_id))
    }
}

/// Args for `conversationNetwork.recallMessage`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecallMessageArgs {
    #[serde(alias = "message_id")]
    pub message_id: i64,
}

impl RecallMessageArgs {
    pub(crate) fn parse(raw: &str) -> Result<RecallMessageRequest, OpError> {
        let args: Self = parse_json(raw)?;
        let message_id = validate_positive_i64("messageId", args.message_id)?;
        Ok(RecallMessageRequest { message_id })
    }
}

/// Args for `conversationNetwork.setReaction`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SetReactionArgs {
    #[serde(alias = "message_id")]
    pub message_id: i64,
    pub reaction: ConversationReactionCode,
    pub active: bool,
    #[serde(default)]
    pub count: Option<u32>,
    #[serde(alias = "client_mutation_id")]
    pub client_mutation_id: String,
}

impl SetReactionArgs {
    pub(crate) fn parse(raw: &str) -> Result<SetConversationReactionRequest, OpError> {
        let args: Self = parse_json(raw)?;
        let message_id = validate_positive_i64("messageId", args.message_id)?;
        let client_mutation_id = validate_non_empty_identifier(
            "clientMutationId",
            &args.client_mutation_id,
            MAX_CLIENT_MUTATION_ID_BYTES,
        )?;
        Ok(SetConversationReactionRequest {
            message_id,
            reaction: args.reaction,
            active: args.active,
            count: args.count,
            client_mutation_id,
        })
    }
}

/// Args for `conversationNetwork.deepScanGroupMembers` and `conversationNetwork.syncZaloGroupHistory`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConversationIdArgs {
    #[serde(alias = "conversation_id")]
    pub conversation_id: i64,
}

impl ConversationIdArgs {
    pub(crate) fn parse(raw: &str) -> Result<i64, OpError> {
        let args: Self = parse_json(raw)?;
        validate_positive_i64("conversationId", args.conversation_id)
    }
}

/// Args for `zalo.startQrLogin` (accepts empty object `{}`).
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct StartQrLoginArgs {}

impl StartQrLoginArgs {
    pub(crate) fn parse(raw: &str) -> Result<Self, OpError> {
        parse_json(raw)
    }
}

/// Args for `zalo.deleteSession` and `zalo.verifySession`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionKeyArgs {
    #[serde(alias = "accountKey", alias = "account_key")]
    pub imei: String,
}

impl SessionKeyArgs {
    pub(crate) fn parse(raw: &str) -> Result<String, OpError> {
        let args: Self = parse_json(raw)?;
        validate_non_empty_identifier("imei", &args.imei, MAX_ACCOUNT_KEY_BYTES)
    }
}

/// Args for `zalo.reconnect`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReconnectArgs {
    #[serde(alias = "account_key", alias = "imei")]
    pub account_key: String,
}

impl ReconnectArgs {
    pub(crate) fn parse(raw: &str) -> Result<String, OpError> {
        let args: Self = parse_json(raw)?;
        validate_non_empty_identifier("accountKey", &args.account_key, MAX_ACCOUNT_KEY_BYTES)
    }
}
