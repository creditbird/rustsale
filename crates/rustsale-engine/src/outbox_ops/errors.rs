//! How a core failure becomes an engine `err` (`OpError`). Same sorting as `native/src/error.rs`, with stable
//! numeric codes in place of the string codes (`WORKER_PROTOCOL.md` section 8: `"err":{"code":N,"message":"..."}`).

use crate::dispatch::OpError;
use crate::proto::{ERR_BUSY, ERR_INTERNAL, ERR_INVALID_REQUEST};
use rustsale_core::conversation::error::{
    ConversationCommandError, ConversationErrorCode, SendTargetError,
};

/// `ConversationErrorCode` is `-300 - its position in the enum`. The match is exhaustive on purpose: a new core
/// code does not compile until it gets a number here (and a row in `docs/v4/engine-outbox-ops.md`).
pub const fn code_number(code: ConversationErrorCode) -> i64 {
    match code {
        ConversationErrorCode::CapabilityDenied => -300,
        ConversationErrorCode::AccountDisconnected => -301,
        ConversationErrorCode::StageExpired => -302,
        ConversationErrorCode::StageAlreadyClaimed => -303,
        ConversationErrorCode::FileTooLarge => -304,
        ConversationErrorCode::UnsupportedMedia => -305,
        ConversationErrorCode::QuoteNotReady => -306,
        ConversationErrorCode::ProviderAuth => -307,
        ConversationErrorCode::ProviderRateLimited => -308,
        ConversationErrorCode::DeliveryUnknown => -309,
        ConversationErrorCode::RecallNotAllowed => -310,
        ConversationErrorCode::InvalidRequest => -311,
        ConversationErrorCode::NotFound => -312,
        ConversationErrorCode::MediaMetadataUnavailable => -313,
        ConversationErrorCode::ProviderFailure => -314,
        ConversationErrorCode::ReactionNotSupported => -315,
        ConversationErrorCode::ReactionRemovalNotVerified => -316,
        ConversationErrorCode::ReactionDeliveryUnknown => -317,
        ConversationErrorCode::ForwardNotSupported => -318,
        ConversationErrorCode::ForwardSourceMissingProviderIds => -319,
        ConversationErrorCode::ForwardTargetAccountMismatch => -320,
        ConversationErrorCode::ForwardTargetLimitExceeded => -321,
        ConversationErrorCode::ForwardDeliveryUnknown => -322,
        ConversationErrorCode::TemplateLimitExceeded => -323,
        ConversationErrorCode::TemplateShortcutConflict => -324,
        ConversationErrorCode::InvalidMentionRange => -325,
        ConversationErrorCode::MentionParticipantNotFound => -326,
        ConversationErrorCode::MentionDirectConversationUnsupported => -327,
    }
}

fn coded(code: i64, message: impl Into<String>) -> OpError {
    OpError::Coded {
        code,
        message: message.into(),
    }
}

/// An argument the caller got wrong. The serde text is not passed on: it can quote the offending value.
pub fn invalid_args(op: &str) -> OpError {
    coded(ERR_INVALID_REQUEST, format!("invalid arguments for {op}"))
}

/// A row id outside `0..=2^53` (the range JS can hold exactly).
pub fn id_out_of_range() -> OpError {
    coded(ERR_INVALID_REQUEST, "id is out of range")
}

/// The reply could not be encoded.
pub fn cannot_encode() -> OpError {
    coded(ERR_INTERNAL, "cannot encode the reply")
}

/// The shared core is not running or has no conversation state. The detail goes to stderr (it can hold paths).
pub fn core_unavailable(detail: &str) -> OpError {
    eprintln!("rustsale-engine: conversation core unavailable: {detail}");
    coded(ERR_INTERNAL, "conversation core unavailable")
}

/// SQLite said another connection holds the lock (`database is locked`, `SQLITE_BUSY`). It clears by itself, so
/// the app gets the retryable `unavailable` instead of a refused request.
pub fn is_transient_lock(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("database is locked")
        || lower.contains("database table is locked")
        || lower.contains("sqlite_busy")
        || lower.contains("sqlite_locked")
        || lower.contains("database is busy")
}

/// A typed core failure keeps its own stable code and message, except a transient SQLite lock: that is `-108`
/// (busy, retry) whatever code the core put on it.
pub fn from_command_error(error: &ConversationCommandError) -> OpError {
    if is_transient_lock(&error.message) {
        return coded(ERR_BUSY, error.message.clone());
    }
    coded(code_number(error.code), error.message.clone())
}

/// A message that cannot be queued to its target: missing rows are `not_found`, an account of another
/// conversation is `invalid_request`, an account that is not connected is `account_disconnected`.
pub fn from_send_target(error: &SendTargetError) -> OpError {
    match error {
        SendTargetError::ConversationNotFound(_) | SendTargetError::AccountNotFound(_) => coded(
            code_number(ConversationErrorCode::NotFound),
            error.to_string(),
        ),
        SendTargetError::AccountMismatch { .. } => coded(
            code_number(ConversationErrorCode::InvalidRequest),
            error.to_string(),
        ),
        SendTargetError::AccountUnavailable { .. } => coded(
            code_number(ConversationErrorCode::AccountDisconnected),
            error.to_string(),
        ),
        // The database text can carry SQL: it goes to stderr, never to the app.
        SendTargetError::Database(detail) => {
            eprintln!("rustsale-engine: send target check failed: {detail}");
            coded(ERR_INTERNAL, "database error")
        }
    }
}

/// The core's plain `String` failures carry no code, so the text is sorted into the few codes the app can act
/// on (the rules of `CoreApiError::from(String)` in `native/src/error.rs`); anything else stays a legacy text
/// error the app shows as is.
pub fn from_core_text(message: String) -> OpError {
    if is_transient_lock(&message) {
        return coded(ERR_BUSY, message);
    }
    let lower = message.to_lowercase();
    let schema_fault = lower.contains("no such table")
        || lower.contains("no such column")
        || lower.contains("no such index");
    if schema_fault {
        // The raw message can carry the statement: the app only learns the kind.
        eprintln!("rustsale-engine: database schema error: {message}");
        return coded(ERR_INTERNAL, "database error");
    }
    let code = if lower.contains("not found")
        || lower.contains("no such")
        || lower.contains("returned no rows")
        || lower.contains("does not exist")
        || lower.contains("không tồn tại")
    {
        Some(ConversationErrorCode::NotFound)
    } else if lower.contains("invalid")
        || lower.contains("must not be empty")
        || lower.contains("required")
        || lower.contains("unsupported")
    {
        Some(ConversationErrorCode::InvalidRequest)
    } else if lower.contains("not logged in")
        || lower.contains("disconnected")
        || lower.contains("unavailable")
        || lower.contains("not running")
    {
        Some(ConversationErrorCode::AccountDisconnected)
    } else {
        None
    };
    match code {
        Some(code) => coded(code_number(code), message),
        None => OpError::Domain(message),
    }
}
